import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createRequire } from 'node:module';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
  type ProviderProfile,
  type QuotaOverviewItem,
  type RuntimeSource,
  type Session,
  type SessionTopologyInfo,
} from '../packages/core/src/index.ts';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionSuccessionCandidate,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createCapabilityProviderRegistry } from '../apps/daemon/src/server/capability-providers.ts';
import { createSessionSuccessionRegistry } from '../apps/daemon/src/session-target-redirect.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainStore,
} from '../plugins/captain/src/index.ts';
import { deriveCaptainGenerationCreateOperationId } from '../plugins/captain/src/self-handover-helpers.ts';
import { registerCaptainSuccessionAdapter } from '../plugins/captain/src/succession-adapter.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  deterministicUuid as mattersDeterministicUuid,
  inspectMatterSuccession,
} from '../plugins/matters/src/succession-helpers.ts';
import { MattersStore } from '../plugins/matters/src/store.ts';
import { PostgresMattersStore } from '../plugins/matters/src/store-postgres.ts';
import type { MattersStoreLike } from '../plugins/matters/src/store-types.ts';
import {
  classifyTarget,
  createStandbyPlugin,
  extractRemainingPercent,
  PostgresStandbyStore,
  registerCli,
  resolveChannelTrustDomain,
  SqliteStandbyStore,
  StandbyClient,
  StandbyEngine,
  standbyTools,
  type StandbyScheduler,
  type StandbyStoreLike,
} from '../plugins/standby/src/index.ts';
import { quotaSource } from './helpers/v5-duty.ts';

test('amount quota respects decimal boundaries, invalid evidence, owners and lowest window', () => {
  const { metrics, overview } = quotaSource(Date.now);
  const amount = (limit: string, values: { used?: string; remaining?: string }) => {
    metrics.primary = { kind: 'amount', unit: 'credits', limit, ...values };
    return extractRemainingPercent(overview(), 'codex', 'primary');
  };
  for (const bad of ['', '0', '-1', 'Infinity', 'NaN', '0x20', '1e2']) {
    assert.equal(amount(bad, { remaining: '100' }), undefined);
  }
  for (const bad of ['', ' ', 'Infinity', 'NaN']) {
    assert.equal(amount('100', { used: bad }), undefined);
    assert.equal(amount('100', { remaining: bad, used: '0' }), undefined);
  }
  assert.equal(amount('0.35', { used: '0.28' }), 20);
  assert.equal(amount('0.35', { remaining: '0.07' }), 20);
  const below = amount('100', { remaining: '19.999999999999999999' });
  assert.ok(below !== undefined && below > 19 && below < 20);
  assert.equal(amount('100', { remaining: '0', used: '0' }), 0);
  assert.equal(amount('100', { remaining: '-10' }), 0);
  assert.equal(amount('100', { remaining: '110' }), 100);
  assert.equal(amount('100', { used: '150' }), 0);
  assert.equal(amount('100', { used: '-1' }), 100);
  metrics.other = { kind: 'percent', remainingPercent: 1, usedPercent: 99 };
  assert.equal(amount('80', { remaining: '10' }), 12.5);
  const first = overview();
  metrics.primary = { kind: 'percent', remainingPercent: 40, usedPercent: 60 };
  assert.equal(extractRemainingPercent([...overview(), ...first], 'codex', 'primary'), 12.5);
  assert.equal(extractRemainingPercent([...first, ...overview()], 'codex', 'primary'), 12.5);
});

function createPgliteDbContext(pglite: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const executor: PluginSqlExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    async ping() {
      return true;
    },
    query: executor.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pglite.transaction(async (tx) =>
        fn({
          async query<R extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<R>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
  };
}

interface MockEngineHarness {
  host: PierPluginServerHost;
  sessions: Map<string, Session & { running?: boolean }>;
  topologyExtras: Map<string, SessionTopologyInfo>;
  exhaustions: Array<{
    agent: string;
    providerId: string;
    observedAt: string;
    expiresAt: string;
    code?: string;
  }>;
  successionCalls: ExecuteSessionSuccessionInput[];
  createdSessionCalls: Array<{ agent: string; cwd: string; requestId: string; provider?: string }>;
  emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }>;
  createdByRequestId: Map<string, string>;
  operations: Map<string, PluginOperationRecord>;
  quotaOverviewItems: QuotaOverviewItem[];
  quotaOverviewError?: Error;
  readSessionErrorFor: Set<string>;
  setCandidateSession(matterId: string, sessionId: string, title?: string): void;
  setTopologyEntry(sessionId: string, info: SessionTopologyInfo): void;
  setSessionRunning(sessionId: string, running: boolean): void;
}

function createMockEngineHarness(opts: {
  providers: ProviderProfile[];
  runtimes: RuntimeSource[];
}): MockEngineHarness {
  const sessions = new Map<string, Session & { running?: boolean }>();
  const candidates = new Map<string, SessionSuccessionCandidate>();
  const topologyExtras = new Map<string, SessionTopologyInfo>();
  const exhaustions: MockEngineHarness['exhaustions'] = [];
  const successionCalls: ExecuteSessionSuccessionInput[] = [];
  const createdSessionCalls: MockEngineHarness['createdSessionCalls'] = [];
  const emittedEvents: MockEngineHarness['emittedEvents'] = [];
  const createdByRequestId = new Map<string, string>();
  const operations = new Map<string, PluginOperationRecord>();
  const readSessionErrorFor = new Set<string>();
  const harnessState: {
    quotaOverviewItems: QuotaOverviewItem[];
    quotaOverviewError?: Error;
  } = {
    quotaOverviewItems: [],
  };
  let seq = 0;

  const setCandidateSession = (matterId: string, sessionId: string, title = 'Core Matter') => {
    candidates.set(matterId, {
      sessionId,
      groupId: matterId,
      groupTitle: title,
      isCutoverBlocked: false,
      openWorkCount: 0,
    });
  };

  const setTopologyEntry = (sessionId: string, info: SessionTopologyInfo) => {
    topologyExtras.set(sessionId, info);
  };

  const setSessionRunning = (sessionId: string, running: boolean) => {
    const cur = sessions.get(sessionId);
    if (cur) {
      cur.running = running;
      cur.activity = { state: running ? 'running' : 'idle' };
    }
  };

  const host = {
    stateDir: '/tmp',
    options: {},
    workspace: () => ({ id: 'local', role: 'hub' as const }),
    onWorkspaceChange: () => () => {},
    captureSubject: () => undefined,
    requestAs: async () => {
      throw new Error('not implemented');
    },
    watchEvents: () => () => {},
    registerAgentTool() {},
    registerRoutes() {},
    registerWebSocket() {
      throw new Error('not implemented');
    },
    issueStreamTicket() {
      throw new Error('not implemented');
    },
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => 'hub' as const,
    callDevicePlugin: async () => {
      throw new Error('not implemented');
    },
    openDeviceStream: async () => {
      throw new Error('not implemented');
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [...sessions.values()], issues: [] }),
    listProviders: () => opts.providers,
    listRuntimeRoots: () => [],
    listRuntimeSources: () => opts.runtimes,
    listQuotaExhaustions: () => exhaustions,
    readQuotaOverview: async () => {
      if (harnessState.quotaOverviewError) {
        throw harnessState.quotaOverviewError;
      }
      return harnessState.quotaOverviewItems;
    },
    registerAttentionProvider() {},
    listSuccessionCandidates: async () => [...candidates.values()],
    readSessionTopology: async () => {
      const map = new Map<string, SessionTopologyInfo>(
        [...candidates.values()].map((c) => [c.sessionId, { groupId: c.groupId, role: 'lead' }]),
      );
      for (const [sid, info] of topologyExtras.entries()) {
        map.set(sid, info);
      }
      return map;
    },
    readCreatedSessionId: (requestId: string) => createdByRequestId.get(requestId),
    async executeSessionSuccession(
      input: ExecuteSessionSuccessionInput,
    ): Promise<ExecuteSessionSuccessionResult> {
      successionCalls.push(input);
      seq += 1;
      const from = sessions.get(input.fromSessionId);
      const toSessionId = `standby-sess-${seq}`;
      const nextAgent = input.targetOverride?.agent ?? from?.agent ?? 'codex';
      const nextProvider = input.targetOverride?.provider ?? from?.provider ?? 'native';
      sessions.set(toSessionId, {
        id: toSessionId,
        nativeId: toSessionId,
        agent: nextAgent,
        provider: nextProvider,
        title: `${from?.title ?? 'Session'} (gen ${seq + 1})`,
        cwd: from?.cwd ?? '/tmp',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      const matterId = input.groupId ?? 'm-1';
      const existing = candidates.get(matterId);
      if (existing) {
        candidates.set(matterId, { ...existing, sessionId: toSessionId });
      }
      if (input.requestId) {
        createdByRequestId.set(input.requestId, toSessionId);
      }
      return {
        fromSessionId: input.fromSessionId,
        toSessionId,
        groupId: matterId,
        groupTitle: existing?.groupTitle ?? 'Core Matter',
        distilled: false,
        transferredWorkCount: 0,
      };
    },
    emitPluginEvent(ev: { type: string; payload?: Record<string, unknown> }) {
      emittedEvents.push({ type: ev.type, payload: ev.payload });
    },
    onEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    readOperation: async (requestId: string) => operations.get(requestId),
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [...sessions.values()], issues: [] }),
    async readSession(sessionId: string) {
      if (readSessionErrorFor.has(sessionId)) {
        throw new PierError('session_read_unavailable', '会话状态暂时不可读取。', 503);
      }
      const s = sessions.get(sessionId);
      if (!s) throw new PierError('not_found', '会话不存在。', 404);
      return {
        session: s,
        provider: s.provider,
        messages: [],
        access: { mode: 'reply' as const },
      };
    },
    async readSessionConfiguration(sessionId: string) {
      const s = sessions.get(sessionId);
      if (!s) throw new PierError('not_found', '会话不存在。', 404);
      return {
        session: s,
        provider: s.provider,
      };
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => {
      throw new Error('not implemented');
    },
    async createSession(input: {
      agent: string;
      cwd: string;
      requestId: string;
      settings?: { provider?: string };
    }) {
      createdSessionCalls.push({
        agent: input.agent,
        cwd: input.cwd,
        requestId: input.requestId,
        provider: input.settings?.provider,
      });
      seq += 1;
      const sessionId = `standalone-standby-${seq}`;
      sessions.set(sessionId, {
        id: sessionId,
        nativeId: sessionId,
        agent: input.agent,
        provider: input.settings?.provider ?? 'native',
        title: `Standalone Standby ${seq}`,
        cwd: input.cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      createdByRequestId.set(input.requestId, sessionId);
      return { sessionId, requestId: input.requestId, accepted: true };
    },
    log() {},
  } as unknown as PierPluginServerHost;

  return {
    host,
    sessions,
    topologyExtras,
    exhaustions,
    successionCalls,
    createdSessionCalls,
    emittedEvents,
    createdByRequestId,
    operations,
    get quotaOverviewItems() {
      return harnessState.quotaOverviewItems;
    },
    set quotaOverviewItems(items: QuotaOverviewItem[]) {
      harnessState.quotaOverviewItems = items;
    },
    get quotaOverviewError() {
      return harnessState.quotaOverviewError;
    },
    set quotaOverviewError(err: Error | undefined) {
      harnessState.quotaOverviewError = err;
    },
    readSessionErrorFor,
    setCandidateSession,
    setTopologyEntry,
    setSessionRunning,
  };
}

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] Standby store + engine: optimistic lock, passive failover, single-flight dedupe, trustDomain fail-closed, hysteresis + running deferral, return & restart recovery`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-standby-${driver}-`));
    let pglite: PGlite | undefined;
    let store: StandbyStoreLike;

    const openStore = async (): Promise<StandbyStoreLike> => {
      if (driver === 'sqlite') {
        return new SqliteStandbyStore(stateDir);
      }
      if (!pglite) pglite = new PGlite();
      const pgStore = new PostgresStandbyStore(createPgliteDbContext(pglite, 'public'));
      await pgStore.init();
      return pgStore;
    };

    store = await openStore();
    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    let nowMs = Date.parse('2027-01-01T10:00:00.000Z');
    const providers: ProviderProfile[] = [
      {
        id: 'corp-primary',
        label: 'Internal Primary',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'ext-personal',
        label: 'Personal External',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'external',
        hasCredentials: true,
      },
      {
        id: 'corp-backup',
        label: 'Internal Backup',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-fallback',
        label: 'Internal Fallback',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
    ];
    const runtimes: RuntimeSource[] = [
      {
        id: 'codex',
        label: 'Codex',
        canCreate: true,
        supportedWireApis: ['openai-responses'],
      },
    ];

    const harness = createMockEngineHarness({ providers, runtimes });
    const originSessionId = 'codex.main-1';
    harness.sessions.set(originSessionId, {
      id: originSessionId,
      nativeId: 'main-1',
      agent: 'codex',
      provider: 'corp-primary',
      title: 'Release Coordinator',
      cwd: stateDir,
      updatedAt: new Date(nowMs).toISOString(),
      activity: { state: 'idle' },
    });
    harness.setCandidateSession('matter-1', originSessionId, 'Release Matter');

    const engine = new StandbyEngine(store, harness.host, {
      clock: () => nowMs,
      maxEvents: 50,
    });

    // 1. Policy optimistic lock
    const initial = await engine.getPolicy();
    assert.equal(initial.enabled, false);
    assert.equal(initial.revision, 1);
    assert.equal(initial.strictTrustDomain, true);

    const updated = await engine.updatePolicy({
      enabled: true,
      expectedRevision: 1,
      hysteresisMinutes: 30,
      recoveryMinRemainPct: 20,
      returnMode: 'confirm',
      strictTrustDomain: true,
      priorityPool: [
        {
          id: 'codex:ext-personal',
          label: 'Personal External',
          agent: 'codex',
          provider: 'ext-personal',
          trustDomain: 'external',
        },
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
        {
          id: 'codex:corp-fallback',
          label: 'Internal Fallback',
          agent: 'codex',
          provider: 'corp-fallback',
          trustDomain: 'internal',
        },
      ],
    });
    assert.equal(updated.revision, 2);
    await assert.rejects(
      () => engine.updatePolicy({ enabled: false, expectedRevision: 1 }),
      (err: unknown) => err instanceof PierError && err.code === 'revision_conflict',
    );

    // 2. Passive quota.channel_exhausted + concurrent turn.failed -> single-flight, skips external (fail-closed) -> picks corp-backup
    harness.exhaustions.push({
      agent: 'codex',
      providerId: 'corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      expiresAt: new Date(nowMs + 3600_000).toISOString(),
      code: 'quota_exhausted',
    });
    const exhaustedEv: PierEvent = {
      cursor: 1,
      source: 'native',
      type: 'quota.channel_exhausted',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', reason: 'quota_exhausted' },
    };
    const turnFailedEv: PierEvent = {
      cursor: 2,
      source: 'native',
      type: 'turn.failed',
      agent: 'codex',
      sessionId: originSessionId,
      observedAt: new Date(nowMs).toISOString(),
      lastFailure: {
        kind: 'quota_exhausted',
        agent: 'codex',
        providerId: 'corp-primary',
        code: 'quota_exhausted',
        detail: 'quota exhausted',
        retryable: false,
        observedAt: new Date(nowMs).toISOString(),
      },
    };
    engine.handleEvent(exhaustedEv);
    engine.handleEvent(turnFailedEv);
    await new Promise((r) => setTimeout(r, 60));

    assert.equal(
      harness.successionCalls.length,
      1,
      'concurrent exhaustion events must trigger strictly 1 failover',
    );
    assert.equal(harness.successionCalls[0]!.targetOverride?.provider, 'corp-backup');

    const statusAfterSwitch = await engine.getStatus();
    assert.equal(statusAfterSwitch.activeDuties.length, 1);
    const duty = statusAfterSwitch.activeDuties[0]!;
    assert.equal(duty.status, 'on_duty');
    assert.equal(duty.originChannelKey, 'codex:corp-primary');
    assert.equal(duty.standbyChannelKey, 'codex:corp-backup');
    assert.ok(
      statusAfterSwitch.events.some(
        (e) => e.kind === 'trust_domain_blocked' && e.targetChannelKey === 'codex:ext-personal',
      ),
      'external candidate must be blocked and audited under strictTrustDomain',
    );

    // Manual switch to external channel must ALSO fail closed (403)
    await assert.rejects(
      () =>
        engine.manualSwitch({
          sessionId: duty.standbySessionId,
          candidateId: 'codex:ext-personal',
        }),
      (err: unknown) => err instanceof PierError && err.code === 'trust_domain_blocked',
    );

    // 3. Hysteresis cooldown & running-session deferral
    harness.exhaustions.length = 0; // origin no longer cooling
    nowMs += 10 * 60_000; // only 10 min elapsed (< 30 min hysteresis)
    engine.handleEvent({
      cursor: 3,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', remainingPercent: 80 },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal((await store.getDuty(duty.id))?.status, 'on_duty', 'hysteresis must hold off');

    // Past hysteresis (35 min), but remainingPercent=10 < 20 -> still holds off
    nowMs += 25 * 60_000;
    engine.handleEvent({
      cursor: 4,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', remainingPercent: 10 },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      (await store.getDuty(duty.id))?.status,
      'on_duty',
      'recovery below recoveryMinRemainPct must hold off',
    );

    // RemainingPercent=60 >= 20, but standby session is running -> must defer until idle
    harness.setSessionRunning(duty.standbySessionId, true);
    engine.handleEvent({
      cursor: 5,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', remainingPercent: 60 },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      (await store.getDuty(duty.id))?.status,
      'on_duty',
      'must never promote/interrupt while standby session is running',
    );

    // Standby session finishes turn -> immediately promotes to origin_recovered
    harness.setSessionRunning(duty.standbySessionId, false);
    engine.handleEvent({
      cursor: 6,
      source: 'native',
      type: 'turn.completed',
      agent: 'codex',
      sessionId: duty.standbySessionId,
      observedAt: new Date(nowMs).toISOString(),
    });
    await new Promise((r) => setTimeout(r, 40));
    const recoveredDuty = await store.getDuty(duty.id);
    assert.equal(recoveredDuty?.status, 'origin_recovered');
    assert.ok(recoveredDuty?.recoveredAt);

    // 4. Restart recovery: reopen a fresh store/engine instance and verify active duty survives
    await store.close();
    store = await openStore();
    const restartedEngine = new StandbyEngine(store, harness.host, { clock: () => nowMs });
    t.after(() => {
      engine.close();
      restartedEngine.close();
    });
    const afterRestart = await restartedEngine.getStatus();
    assert.equal(afterRestart.activeDuties.length, 1);
    assert.equal(afterRestart.activeDuties[0]!.id, duty.id);
    assert.equal(afterRestart.activeDuties[0]!.status, 'origin_recovered');

    // Dismiss return sets dismissedReturnAt
    const dismissed = await restartedEngine.dismissReturn({ dutyId: duty.id });
    assert.ok(dismissed.duty.dismissedReturnAt);

    // One-click return hands back to corp-primary and marks duty returned
    const returned = await restartedEngine.returnToOrigin({ dutyId: duty.id });
    assert.equal(returned.duty.status, 'returned');
    assert.ok(returned.duty.returnedAt);
    assert.equal(harness.successionCalls.at(-1)?.targetOverride?.provider, 'corp-primary');
  });

  test(`[${driver}] P0-2 + P0-3: exact target isolation (member cannot hijack lead) & fail-closed trustDomain across all 3 paths`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-standby-sec-${driver}-`));
    let pglite: PGlite | undefined;
    const store: StandbyStoreLike =
      driver === 'sqlite'
        ? new SqliteStandbyStore(stateDir)
        : await (async () => {
            pglite = new PGlite();
            const pg = new PostgresStandbyStore(createPgliteDbContext(pglite, 'public'));
            await pg.init();
            return pg;
          })();
    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const nowMs = Date.parse('2027-01-01T11:00:00.000Z');
    const providers: ProviderProfile[] = [
      {
        id: 'corp-primary',
        label: 'Internal Primary',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-backup',
        label: 'Internal Backup',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'undeclared-proxy',
        label: 'Undeclared Proxy',
        mode: 'proxy',
        wireApi: 'openai-responses',
        hasCredentials: true,
      },
      {
        id: 'ext-proxy',
        label: 'External Proxy',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'external',
        hasCredentials: true,
      },
    ];
    // Base runtime is marked 'internal' — proxy without trustDomain MUST NOT inherit it.
    const runtimes: RuntimeSource[] = [
      {
        id: 'codex',
        label: 'Codex',
        canCreate: true,
        trustDomain: 'internal',
        supportedWireApis: ['openai-responses'],
      },
    ];

    assert.equal(
      resolveChannelTrustDomain('codex', 'undeclared-proxy', providers, runtimes),
      undefined,
      'undeclared proxy must never inherit base runtime internal trustDomain',
    );
    assert.equal(
      resolveChannelTrustDomain('codex', 'native', providers, runtimes),
      'internal',
      'native runtime retains its declared trustDomain',
    );

    const harness = createMockEngineHarness({ providers, runtimes });
    const leadA = 'codex.lead-a';
    const memberB = 'codex.member-b';
    const childC = 'codex.child-c';
    const standaloneS = 'codex.standalone-s';

    for (const [id, provider] of [
      [leadA, 'corp-primary'],
      [memberB, 'undeclared-proxy'],
      [childC, 'corp-primary'],
      [standaloneS, 'undeclared-proxy'],
    ] as const) {
      harness.sessions.set(id, {
        id,
        nativeId: id,
        agent: 'codex',
        provider,
        title: id,
        cwd: stateDir,
        updatedAt: new Date(nowMs).toISOString(),
        activity: { state: 'idle' },
      });
    }
    harness.setCandidateSession('matter-M', leadA, 'Matter M');
    harness.setTopologyEntry(memberB, { groupId: 'matter-M', role: 'member' });
    harness.setTopologyEntry(childC, {
      groupId: 'matter-M',
      role: 'managed_child',
      isManagedChild: true,
    });

    // P0-2: classifyTarget exactness
    const leadClass = await classifyTarget(harness.host, leadA, 'matter-M');
    assert.equal(leadClass.targetKind, 'matter_lead');
    assert.equal(leadClass.matterId, 'matter-M');
    assert.equal(leadClass.successionCandidate?.sessionId, leadA);

    const memberClass = await classifyTarget(harness.host, memberB, 'matter-M');
    assert.equal(memberClass.targetKind, 'session');
    assert.equal(memberClass.matterId, undefined);
    assert.equal(memberClass.groupId, 'matter-M');
    assert.equal(memberClass.successionCandidate, undefined);

    const childClass = await classifyTarget(harness.host, childC, 'matter-M');
    assert.equal(childClass.targetKind, 'session');
    assert.equal(childClass.matterId, undefined);
    assert.equal(childClass.successionCandidate, undefined);

    await assert.rejects(
      () => classifyTarget(harness.host, memberB, 'matter-OTHER'),
      (err: unknown) => err instanceof PierError && err.code === 'standby_target_mismatch',
    );
    await assert.rejects(
      () => classifyTarget(harness.host, standaloneS, 'matter-M'),
      (err: unknown) => err instanceof PierError && err.code === 'standby_target_mismatch',
    );

    const engine = new StandbyEngine(store, harness.host, { clock: () => nowMs });
    t.after(() => engine.close());
    await engine.updatePolicy({
      enabled: true,
      strictTrustDomain: true,
      matterOverrides: {
        'matter-M': { trustDomain: 'internal' },
      },
      priorityPool: [
        {
          id: 'codex:undeclared-proxy',
          label: 'Undeclared Proxy',
          agent: 'codex',
          provider: 'undeclared-proxy',
        },
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
      ],
    });

    // P0-3 path 1: discovered candidate for undeclared-proxy must NOT inherit runtime internal
    const cands = await engine.listCandidates();
    const undeclaredCand = cands.candidates.find((c) => c.id === 'codex:undeclared-proxy');
    assert.ok(undeclaredCand);
    assert.equal(undeclaredCand.trustDomain, undefined);

    // P0-2: member-B & child-C quota turn.failed MUST NOT trigger failover or touch lead-A
    for (const sid of [memberB, childC]) {
      engine.handleEvent({
        cursor: 10,
        source: 'native',
        type: 'turn.failed',
        agent: 'codex',
        sessionId: sid,
        observedAt: new Date(nowMs).toISOString(),
        lastFailure: {
          kind: 'quota_exhausted',
          agent: 'codex',
          providerId: 'corp-primary',
          code: 'quota_exhausted',
          detail: 'exhausted',
          retryable: false,
          observedAt: new Date(nowMs).toISOString(),
        },
      });
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(harness.successionCalls.length, 0, 'member quota failure must never hijack lead');
    assert.equal(harness.createdSessionCalls.length, 0);

    // P0-3 path 2: manual switch with ONLY sessionId=memberB (no matterId!) resolves matter-M from topology
    // and blocks switching to external/undeclared proxy because matterOverrides['matter-M'].trustDomain === 'internal'
    await assert.rejects(
      () => engine.manualSwitch({ sessionId: memberB, candidateId: 'codex:ext-proxy' }),
      (err: unknown) => err instanceof PierError && err.code === 'trust_domain_blocked',
    );
    await assert.rejects(
      () => engine.manualSwitch({ sessionId: memberB, candidateId: 'codex:undeclared-proxy' }),
      (err: unknown) => err instanceof PierError && err.code === 'trust_domain_blocked',
    );

    // P0-2: manual switch with mismatched sessionId + matterId throws 409 standby_target_mismatch
    await assert.rejects(
      () =>
        engine.manualSwitch({
          sessionId: memberB,
          matterId: 'matter-OTHER',
          candidateId: 'codex:corp-backup',
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'standby_target_mismatch' && err.status === 409,
    );

    // P0-2: manual switch with sessionId=memberB, matterId=matter-M switches ONLY memberB as standalone session, never lead-A!
    const memberSwitch = await engine.manualSwitch({
      sessionId: memberB,
      matterId: 'matter-M',
      candidateId: 'codex:corp-backup',
    });
    assert.equal(harness.successionCalls.length, 0, 'must never invoke lead succession for member');
    assert.equal(memberSwitch.duty.targetKind, 'session');
    assert.equal(memberSwitch.duty.matterId, undefined);
    assert.equal(memberSwitch.duty.originSessionId, memberB);

    // P0-3 path 3: returnToOrigin re-validates live provider trustDomain (blocks if origin flipped to external)
    const leadSwitch = await engine.manualSwitch({
      sessionId: leadA,
      candidateId: 'codex:corp-backup',
    });
    assert.equal(harness.successionCalls.length, 1);
    assert.equal(harness.successionCalls[0]!.fromSessionId, leadA);

    // Mutate corp-primary to external after failover
    providers[0] = { ...providers[0]!, trustDomain: 'external' };
    await assert.rejects(
      () => engine.returnToOrigin({ dutyId: leadSwitch.duty.id }),
      (err: unknown) => err instanceof PierError && err.code === 'trust_domain_blocked',
    );
    assert.equal(
      (await store.getDuty(leadSwitch.duty.id))?.status,
      'on_duty',
      'blocked return must leave duty on_duty',
    );

    // Mutate corp-primary to undeclared -> also blocked on return!
    const { trustDomain: _removed, ...undeclaredOrigin } = providers[0]!;
    providers[0] = undeclaredOrigin;
    await assert.rejects(
      () =>
        engine.manualSwitch({
          sessionId: leadSwitch.duty.standbySessionId,
          candidateId: 'codex:corp-primary',
        }),
      (err: unknown) => err instanceof PierError && err.code === 'trust_domain_blocked',
    );
  });

  test(`[${driver}] P1-3 + P1-5 + P1-6: DB active unique constraints, switching crash recovery, persisted hysteresis timer & fail-closed, 1-hop standalone redirect chain A->B->C->D`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-standby-dur-${driver}-`));
    let pglite: PGlite | undefined;
    const openStore = async (): Promise<StandbyStoreLike> => {
      if (driver === 'sqlite') return new SqliteStandbyStore(stateDir);
      if (!pglite) pglite = new PGlite();
      const pg = new PostgresStandbyStore(createPgliteDbContext(pglite, 'public'));
      await pg.init();
      return pg;
    };
    let store = await openStore();
    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    let nowMs = Date.parse('2027-01-01T12:00:00.000Z');
    const providers: ProviderProfile[] = [
      {
        id: 'corp-primary',
        label: 'Internal Primary',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-backup',
        label: 'Internal Backup',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-fallback',
        label: 'Internal Fallback',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
    ];
    const runtimes: RuntimeSource[] = [
      {
        id: 'codex',
        label: 'Codex',
        canCreate: true,
        supportedWireApis: ['openai-responses'],
      },
    ];
    const harness = createMockEngineHarness({ providers, runtimes });

    // --- P1-3a: Dual-DB active unique constraints ---
    const ts = new Date(nowMs).toISOString();
    await store.createDuty({
      id: 'duty-uq-1',
      matterId: 'matter-uq',
      targetKind: 'matter_lead',
      originSessionId: 'sess-uq-origin',
      standbySessionId: '',
      originChannelKey: 'codex:corp-primary',
      originLabel: 'Primary',
      standbyChannelKey: 'codex:corp-backup',
      standbyLabel: 'Backup',
      originAgent: 'codex',
      originProvider: 'corp-primary',
      standbyAgent: 'codex',
      standbyProvider: 'corp-backup',
      status: 'switching',
      switchedAt: ts,
      pendingRequestId: 'req-uq-1',
      pendingAction: 'switch',
      pendingFromSessionId: 'sess-uq-origin',
      updatedAt: ts,
    });
    // Duplicate active matterId rejected with 409
    await assert.rejects(
      async () =>
        store.createDuty({
          id: 'duty-uq-dup-matter',
          matterId: 'matter-uq',
          targetKind: 'matter_lead',
          originSessionId: 'sess-uq-origin-2',
          standbySessionId: '',
          originChannelKey: 'codex:corp-primary',
          originLabel: 'Primary',
          standbyChannelKey: 'codex:corp-backup',
          standbyLabel: 'Backup',
          originAgent: 'codex',
          originProvider: 'corp-primary',
          standbyAgent: 'codex',
          standbyProvider: 'corp-backup',
          status: 'switching',
          switchedAt: ts,
          updatedAt: ts,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'standby_switch_in_progress' && err.status === 409,
    );
    // Duplicate active originSessionId rejected with 409
    await assert.rejects(
      async () =>
        store.createDuty({
          id: 'duty-uq-dup-origin',
          targetKind: 'session',
          originSessionId: 'sess-uq-origin',
          standbySessionId: '',
          originChannelKey: 'codex:corp-primary',
          originLabel: 'Primary',
          standbyChannelKey: 'codex:corp-backup',
          standbyLabel: 'Backup',
          originAgent: 'codex',
          originProvider: 'corp-primary',
          standbyAgent: 'codex',
          standbyProvider: 'corp-backup',
          status: 'on_duty',
          switchedAt: ts,
          updatedAt: ts,
        }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'standby_switch_in_progress' && err.status === 409,
    );
    // Second concurrent fresh switching row for a DIFFERENT session (both standbySessionId='') succeeds!
    await store.createDuty({
      id: 'duty-uq-other-switching',
      targetKind: 'session',
      originSessionId: 'sess-crash-committed',
      standbySessionId: '',
      originChannelKey: 'codex:corp-primary',
      originLabel: 'Primary',
      standbyChannelKey: 'codex:corp-backup',
      standbyLabel: 'Backup',
      originAgent: 'codex',
      originProvider: 'corp-primary',
      standbyAgent: 'codex',
      standbyProvider: 'corp-backup',
      status: 'switching',
      switchedAt: ts,
      pendingRequestId: 'req-crash-committed',
      pendingAction: 'switch',
      pendingFromSessionId: 'sess-crash-committed',
      pendingTargetChannelKey: 'codex:corp-backup',
      pendingTargetLabel: 'Backup',
      pendingTargetAgent: 'codex',
      pendingTargetProvider: 'corp-backup',
      pendingReason: 'manual_switch',
      updatedAt: ts,
    });

    // --- P1-3b: Crash recovery via recoverPendingSwitches() ---
    // req-uq-1 has no created session / failed op -> rolled back (deleted)
    harness.operations.set('req-uq-1', {
      requestId: 'req-uq-1',
      sessionId: 'sess-uq-origin',
      state: 'failed',
    });
    // req-crash-committed created 'sess-crash-new' before crash -> recovered & committed!
    harness.createdByRequestId.set('req-crash-committed', 'sess-crash-new');

    const recoveryEngine = new StandbyEngine(store, harness.host, { clock: () => nowMs });
    t.after(() => recoveryEngine.close());
    const recResult = await recoveryEngine.start();
    assert.equal(recResult.recovered, 1);
    assert.equal(recResult.rolledBack, 1);
    assert.equal(await store.getDuty('duty-uq-1'), undefined, 'failed fresh switch deleted');
    const recoveredDuty = await store.getDuty('duty-uq-other-switching');
    assert.equal(recoveredDuty?.status, 'on_duty');
    assert.equal(recoveredDuty?.standbySessionId, 'sess-crash-new');
    assert.equal(recoveredDuty?.pendingRequestId, undefined);
    assert.deepEqual(await store.getLatestStandaloneRedirect('sess-crash-committed'), {
      targetSessionId: 'sess-crash-new',
      reason: 'standby_session_handover',
    });
    // Clean up recovered standalone duty so subsequent P1-5 timer test only observes its own duty
    await store.deleteDuty('duty-uq-other-switching');

    // --- P1-6: Standalone chained failover A -> B -> C and return to D (1-hop path compression + restart) ---
    const sessA = 'codex.standalone-a';
    harness.sessions.set(sessA, {
      id: sessA,
      nativeId: 'standalone-a',
      agent: 'codex',
      provider: 'corp-primary',
      title: 'Standalone A',
      cwd: stateDir,
      updatedAt: ts,
      activity: { state: 'idle' },
    });
    const swAB = await recoveryEngine.manualSwitch({
      sessionId: sessA,
      candidateId: 'codex:corp-backup',
    });
    const sessB = swAB.newSessionId;
    assert.equal((await store.getLatestStandaloneRedirect(sessA))?.targetSessionId, sessB);

    const swBC = await recoveryEngine.manualSwitch({
      sessionId: sessB,
      candidateId: 'codex:corp-fallback',
    });
    const sessC = swBC.newSessionId;
    assert.equal((await store.getLatestStandaloneRedirect(sessA))?.targetSessionId, sessC);
    assert.equal((await store.getLatestStandaloneRedirect(sessB))?.targetSessionId, sessC);
    assert.equal(await store.getLatestStandaloneRedirect(sessC), undefined);

    const retCD = await recoveryEngine.returnToOrigin({ sessionId: sessC });
    const sessD = retCD.newSessionId;
    assert.equal(retCD.duty.status, 'returned');
    assert.equal((await store.getLatestStandaloneRedirect(sessA))?.targetSessionId, sessD);
    assert.equal((await store.getLatestStandaloneRedirect(sessB))?.targetSessionId, sessD);
    assert.equal((await store.getLatestStandaloneRedirect(sessC))?.targetSessionId, sessD);
    assert.equal(await store.getLatestStandaloneRedirect(sessD), undefined);

    // Reopen store to confirm redirect table survives restart
    recoveryEngine.close();
    await store.close();
    store = await openStore();
    assert.equal((await store.getLatestStandaloneRedirect(sessA))?.targetSessionId, sessD);
    assert.equal((await store.getLatestStandaloneRedirect(sessB))?.targetSessionId, sessD);
    assert.equal((await store.getLatestStandaloneRedirect(sessC))?.targetSessionId, sessD);

    // --- P1-5: Persisted nextRecoveryCheckAt + bounded due timer + fail-closed readSession/quota ---
    let nextTimerId = 0;
    const activeTimers = new Map<number, { fn: () => void; delayMs: number }>();
    const clearedTimerIds: number[] = [];
    const mockScheduler: StandbyScheduler = {
      setTimeout(fn, delayMs) {
        const id = ++nextTimerId;
        activeTimers.set(id, { fn, delayMs });
        return id;
      },
      clearTimeout(handle) {
        const id = handle as number;
        if (activeTimers.delete(id)) clearedTimerIds.push(id);
      },
    };

    const leadTimerSess = 'codex.lead-timer';
    harness.sessions.set(leadTimerSess, {
      id: leadTimerSess,
      nativeId: 'lead-timer',
      agent: 'codex',
      provider: 'corp-primary',
      title: 'Timer Lead',
      cwd: stateDir,
      updatedAt: new Date(nowMs).toISOString(),
      activity: { state: 'idle' },
    });
    harness.setCandidateSession('matter-timer', leadTimerSess, 'Timer Matter');

    const timerEngine = new StandbyEngine(store, harness.host, {
      clock: () => nowMs,
      scheduler: mockScheduler,
    });
    await timerEngine.updatePolicy({
      enabled: true,
      hysteresisMinutes: 30,
      recoveryMinRemainPct: 20,
      returnMode: 'auto_idle',
      strictTrustDomain: true,
      priorityPool: [
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
      ],
    });
    const timerSwitch = await timerEngine.manualSwitch({
      sessionId: leadTimerSess,
      candidateId: 'codex:corp-backup',
    });
    const switchedAtMs = nowMs;

    // Origin recovers early at +10m while standby session is idle -> must persist nextRecoveryCheckAt (+30m) & arm 20m timer
    nowMs = switchedAtMs + 10 * 60_000;
    timerEngine.handleEvent({
      cursor: 100,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', remainingPercent: 85 },
    });
    await new Promise((r) => setTimeout(r, 40));

    const deferredDuty = await store.getDuty(timerSwitch.duty.id);
    assert.equal(deferredDuty?.status, 'on_duty');
    assert.equal(
      deferredDuty?.nextRecoveryCheckAt,
      new Date(switchedAtMs + 30 * 60_000).toISOString(),
    );
    assert.equal(activeTimers.size, 1, 'exactly 1 bounded timer armed');
    assert.equal([...activeTimers.values()][0]!.delayMs, 20 * 60_000);

    // Close & restart engine -> old timer cleared, new engine restores timer from DB!
    timerEngine.close();
    assert.equal(activeTimers.size, 0, 'close() must clear bounded timer with zero leaks');
    assert.ok(clearedTimerIds.length >= 1);

    const restartedTimerEngine = new StandbyEngine(store, harness.host, {
      clock: () => nowMs,
      scheduler: mockScheduler,
    });
    t.after(() => restartedTimerEngine.close());
    await restartedTimerEngine.start();
    assert.equal(
      activeTimers.size,
      1,
      'start() must re-arm persisted recovery timer after restart',
    );

    // Advance to due time (+30m) with readSession throwing -> Fail-Closed! Must NOT promote or auto-return
    nowMs = switchedAtMs + 30 * 60_000;
    harness.readSessionErrorFor.add(timerSwitch.duty.standbySessionId);
    harness.quotaOverviewItems = [
      {
        providerId: 'corp-primary',
        label: 'Internal Primary',
        views: [
          {
            id: 'v1',
            target: { owner: { kind: 'provider', providerId: 'corp-primary' } },
            current: {
              kind: 'available',
              snapshot: {
                fetchedAt: new Date(nowMs).toISOString(),
                windows: [
                  { id: 'w1', label: '5h', metric: { kind: 'percent', remainingPercent: 80 } },
                ],
              },
            },
          },
        ],
      } as unknown as QuotaOverviewItem,
    ];
    const [firstTimerId, firstTimer] = [...activeTimers.entries()][0]!;
    activeTimers.delete(firstTimerId);
    firstTimer.fn();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      (await store.getDuty(timerSwitch.duty.id))?.status,
      'on_duty',
      'readSession failure must fail-closed and not return',
    );
    assert.equal(activeTimers.size, 1, 'deferred check re-arms bounded retry timer');

    // Restore readSession, now inject readQuotaOverview failure -> Fail-Closed! Must NOT skip recoveryMinRemainPct
    harness.readSessionErrorFor.delete(timerSwitch.duty.standbySessionId);
    harness.quotaOverviewError = new Error('quota backend timeout');
    nowMs += 60_000;
    const [secondTimerId, secondTimer] = [...activeTimers.entries()][0]!;
    activeTimers.delete(secondTimerId);
    secondTimer.fn();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      (await store.getDuty(timerSwitch.duty.id))?.status,
      'on_duty',
      'readQuotaOverview failure must fail-closed when recoveryMinRemainPct > 0',
    );

    // Clear error but return empty quotaOverviewItems (no explicit remainingPercent in auto_idle) -> Fail-Closed!
    const savedQuotaItems = harness.quotaOverviewItems;
    harness.quotaOverviewError = undefined;
    harness.quotaOverviewItems = [];
    nowMs += 60_000;
    const [emptyQuotaTimerId, emptyQuotaTimer] = [...activeTimers.entries()][0]!;
    activeTimers.delete(emptyQuotaTimerId);
    emptyQuotaTimer.fn();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(
      (await store.getDuty(timerSwitch.duty.id))?.status,
      'on_duty',
      'auto_idle with recoveryMinRemainPct > 0 must not blindly return when remainingPercent is unknown',
    );

    // Restore explicit remainingPercent=80 -> due timer fires, promotes & auto_idle executes return to origin!
    harness.quotaOverviewItems = savedQuotaItems;
    nowMs += 60_000;
    const [thirdTimerId, thirdTimer] = [...activeTimers.entries()][0]!;
    activeTimers.delete(thirdTimerId);
    thirdTimer.fn();
    await new Promise((r) => setTimeout(r, 50));
    const finalDuty = await store.getDuty(timerSwitch.duty.id);
    assert.equal(finalDuty?.status, 'returned', 'due timer must complete auto_idle return');
    assert.equal(finalDuty?.nextRecoveryCheckAt, undefined);
    assert.equal(activeTimers.size, 0, 'no dangling timer once returned');
  });

  test(`[${driver}] R2 Contract Closing: P0-R1 topology overview fail-closed, P1-R1 dual-lead conflict, P1-R2 derived-op crash recovery (Captain + Matters), P1-R3 stale recovery CAS, P1-R5 expired TTL gate`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-standby-r2-${driver}-`));
    let pglite: PGlite | undefined;
    const openStore = async (): Promise<StandbyStoreLike> => {
      if (driver === 'sqlite') return new SqliteStandbyStore(stateDir);
      if (!pglite) pglite = new PGlite();
      const pg = new PostgresStandbyStore(createPgliteDbContext(pglite, 'public'));
      await pg.init();
      return pg;
    };
    const store = await openStore();
    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    let nowMs = Date.parse('2027-01-01T14:00:00.000Z');
    const providers: ProviderProfile[] = [
      {
        id: 'corp-primary',
        label: 'Internal Primary',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-backup',
        label: 'Internal Backup',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'corp-fallback',
        label: 'Internal Fallback',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        hasCredentials: true,
      },
      {
        id: 'ext-proxy',
        label: 'External Proxy',
        mode: 'proxy',
        wireApi: 'openai-responses',
        trustDomain: 'external',
        hasCredentials: true,
      },
    ];
    const runtimes: RuntimeSource[] = [
      {
        id: 'codex',
        label: 'Codex',
        canCreate: true,
        supportedWireApis: ['openai-responses'],
      },
    ];

    // =========================================================================
    // 1. P0-R1: Real Daemon capabilityProviders.readSessionTopologyOverview()
    //    swallows provider errors and returns { hasProvider: true, available: false }.
    //    Standby MUST detect this and Fail-Closed on strictTrustDomain & explicitMatterId!
    // =========================================================================
    const harness = createMockEngineHarness({ providers, runtimes });
    const memberSecret = 'codex.member-secret-r2';
    harness.sessions.set(memberSecret, {
      id: memberSecret,
      nativeId: 'member-secret-r2',
      agent: 'codex',
      provider: 'ext-proxy',
      title: 'Secret Matter Ordinary Member',
      cwd: stateDir,
      updatedAt: new Date(nowMs).toISOString(),
      activity: { state: 'idle' },
    });

    const topologyProviders: Array<{
      pluginId: string;
      provider: () => Promise<ReadonlyMap<string, SessionTopologyInfo>>;
    }> = [
      {
        pluginId: 'matters',
        provider: async () => {
          throw new Error('simulated matters sqlite busy');
        },
      },
    ];
    const capRegistry = createCapabilityProviderRegistry({
      sessionTopologyProviders: topologyProviders,
      getPrincipal: () => ({ id: 'admin', role: 'admin' }),
      logWarn: () => {},
    });
    const overviewCheck = await capRegistry.readSessionTopologyOverview();
    assert.equal(overviewCheck.hasProvider, true);
    assert.equal(overviewCheck.available, false);
    assert.equal(overviewCheck.degraded, true);
    assert.equal(overviewCheck.items.size, 0);

    const p0r1Host: PierPluginServerHost = {
      ...harness.host,
      readSessionTopology: async () => (await capRegistry.readSessionTopologyOverview()).items,
      readSessionTopologyOverview: () => capRegistry.readSessionTopologyOverview(),
    };
    const p0r1Engine = new StandbyEngine(store, p0r1Host, { clock: () => nowMs });
    t.after(() => p0r1Engine.close());
    await p0r1Engine.updatePolicy({
      enabled: true,
      strictTrustDomain: true,
      matterOverrides: { 'matter-secret': { trustDomain: 'internal' } },
      priorityPool: [
        {
          id: 'codex:ext-proxy',
          label: 'External Proxy',
          agent: 'codex',
          provider: 'ext-proxy',
          trustDomain: 'external',
        },
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
      ],
    });

    // Without explicitMatterId: member of internal matter cannot migrate to external when topology is unavailable!
    await assert.rejects(
      () => p0r1Engine.manualSwitch({ sessionId: memberSecret, candidateId: 'codex:ext-proxy' }),
      (err: unknown) =>
        err instanceof PierError && err.code === 'trust_domain_blocked' && err.status === 403,
    );
    // With explicitMatterId: classifyTarget fails closed with 503 standby_topology_unavailable!
    await assert.rejects(
      () => classifyTarget(p0r1Host, memberSecret, 'matter-secret'),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'standby_topology_unavailable' &&
        err.status === 503,
    );
    await assert.rejects(
      () =>
        p0r1Engine.manualSwitch({
          sessionId: memberSecret,
          matterId: 'matter-secret',
          candidateId: 'codex:corp-backup',
        }),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'standby_topology_unavailable' &&
        err.status === 503,
    );

    // =========================================================================
    // 2. P1-R1: Same-matter dual coordinators A and B MUST NOT overwrite each other's Duty.
    // =========================================================================
    const dualHarness = createMockEngineHarness({ providers, runtimes });
    const leadA = 'codex.dual-lead-a';
    const leadB = 'codex.dual-lead-b';
    for (const sid of [leadA, leadB]) {
      dualHarness.sessions.set(sid, {
        id: sid,
        nativeId: sid,
        agent: 'codex',
        provider: 'corp-primary',
        title: sid,
        cwd: stateDir,
        updatedAt: new Date(nowMs).toISOString(),
        activity: { state: 'idle' },
      });
      dualHarness.setTopologyEntry(sid, { groupId: 'matter-dual', role: 'lead' });
    }
    const dualCandidates: SessionSuccessionCandidate[] = [
      {
        sessionId: leadA,
        groupId: 'matter-dual',
        groupTitle: 'Dual Lead Matter',
        isCutoverBlocked: false,
        openWorkCount: 0,
      },
      {
        sessionId: leadB,
        groupId: 'matter-dual',
        groupTitle: 'Dual Lead Matter',
        isCutoverBlocked: false,
        openWorkCount: 0,
      },
    ];
    const dualHost: PierPluginServerHost = {
      ...dualHarness.host,
      listSuccessionCandidates: async () => dualCandidates,
      readSessionTopologyOverview: async () => ({
        available: true,
        hasProvider: true,
        providerCount: 1,
        items: new Map([...dualHarness.topologyExtras.entries()].map(([k, v]) => [k, v])),
      }),
    };
    const dualEngine = new StandbyEngine(store, dualHost, { clock: () => nowMs });
    t.after(() => dualEngine.close());
    await dualEngine.updatePolicy({
      enabled: true,
      scope: 'all_coordinators',
      strictTrustDomain: true,
      priorityPool: [
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
        {
          id: 'codex:corp-fallback',
          label: 'Internal Fallback',
          agent: 'codex',
          provider: 'corp-fallback',
          trustDomain: 'internal',
        },
      ],
    });

    // Lead A switches to standby C -> duty A -> C
    const switchAC = await dualEngine.manualSwitch({
      sessionId: leadA,
      candidateId: 'codex:corp-backup',
    });
    const standbyC = switchAC.newSessionId;
    dualHarness.setTopologyEntry(standbyC, { groupId: 'matter-dual', role: 'lead' });
    dualCandidates[0] = { ...dualCandidates[0]!, sessionId: standbyC };
    assert.equal(switchAC.duty.originSessionId, leadA);
    assert.equal(switchAC.duty.standbySessionId, standbyC);

    // Lead B encounters quota turn.failed -> auto path MUST NOT overwrite A->C, logs 'conflict'!
    const succCallsBeforeB = dualHarness.successionCalls.length;
    dualEngine.handleEvent({
      cursor: 501,
      source: 'native',
      type: 'turn.failed',
      agent: 'codex',
      sessionId: leadB,
      observedAt: new Date(nowMs).toISOString(),
      lastFailure: {
        kind: 'quota_exhausted',
        agent: 'codex',
        providerId: 'corp-primary',
        code: 'quota_exhausted',
        detail: 'exhausted',
        retryable: false,
        observedAt: new Date(nowMs).toISOString(),
      },
    });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(dualHarness.successionCalls.length, succCallsBeforeB);
    const dutyAfterAutoB = await store.getDuty(switchAC.duty.id);
    assert.equal(dutyAfterAutoB?.originSessionId, leadA);
    assert.equal(dutyAfterAutoB?.standbySessionId, standbyC);
    const conflictEventsAfterAuto = (await store.listEvents(20)).filter(
      (e) => e.kind === 'conflict' && e.sessionId === leadB,
    );
    assert.ok(conflictEventsAfterAuto.length >= 1, 'auto conflict must be audited');

    // Lead B manualSwitch -> MUST throw 409 standby_matter_duty_conflict!
    await assert.rejects(
      () =>
        dualEngine.manualSwitch({
          sessionId: leadB,
          candidateId: 'codex:corp-fallback',
        }),
      (err: unknown) =>
        err instanceof PierError &&
        err.code === 'standby_matter_duty_conflict' &&
        err.status === 409,
    );
    assert.equal(dualHarness.successionCalls.length, succCallsBeforeB);

    // Standby C (the actual active standbySessionId) CAN still relay-upgrade C -> D!
    const switchCD = await dualEngine.manualSwitch({
      sessionId: standbyC,
      candidateId: 'codex:corp-fallback',
    });
    assert.equal(switchCD.duty.id, switchAC.duty.id);
    assert.equal(switchCD.duty.originSessionId, leadA);
    assert.notEqual(switchCD.duty.standbySessionId, standbyC);
    const standbyD = switchCD.newSessionId;
    dualHarness.setTopologyEntry(standbyD, { groupId: 'matter-dual', role: 'lead' });
    dualCandidates[0] = { ...dualCandidates[0]!, sessionId: standbyD };

    // =========================================================================
    // 3. P1-R3: Stale recovery evaluation CAS MUST NOT overwrite concurrent
    //    returned / switching duty!
    // =========================================================================
    await dualEngine.updatePolicy({
      enabled: true,
      hysteresisMinutes: 0,
      recoveryMinRemainPct: 20,
      returnMode: 'auto_idle',
      strictTrustDomain: true,
      priorityPool: [
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
        {
          id: 'codex:corp-fallback',
          label: 'Internal Fallback',
          agent: 'codex',
          provider: 'corp-fallback',
          trustDomain: 'internal',
        },
      ],
    });
    let releaseQuotaBarrier!: () => void;
    let quotaEntered!: () => void;
    const quotaEnteredPromise = new Promise<void>((r) => {
      quotaEntered = r;
    });
    const quotaBarrier = new Promise<void>((r) => {
      releaseQuotaBarrier = r;
    });
    const casHost: PierPluginServerHost = {
      ...dualHost,
      readQuotaOverview: async () => {
        quotaEntered();
        await quotaBarrier;
        return [
          {
            providerId: 'corp-primary',
            label: 'Internal Primary',
            views: [
              {
                id: 'v-cas',
                target: { owner: { kind: 'provider', providerId: 'corp-primary' } },
                current: {
                  kind: 'available',
                  snapshot: {
                    fetchedAt: new Date(nowMs).toISOString(),
                    windows: [
                      { id: 'w1', label: '5h', metric: { kind: 'percent', remainingPercent: 90 } },
                    ],
                  },
                },
              },
            ],
          } as unknown as QuotaOverviewItem,
        ];
      },
    };
    const casEngine = new StandbyEngine(store, casHost, { clock: () => nowMs });
    t.after(() => casEngine.close());
    const emittedBeforeCas = dualHarness.emittedEvents.length;
    const succCallsBeforeCas = dualHarness.successionCalls.length;

    // Kick off async recovery evaluation on standbyD (will pause inside readQuotaOverview)
    casEngine.handleEvent({
      cursor: 601,
      source: 'native',
      type: 'turn.completed',
      agent: 'codex',
      sessionId: standbyD,
      observedAt: new Date(nowMs).toISOString(),
    });
    await quotaEnteredPromise;

    // While evaluation is mid-flight, user manually returns duty D to origin!
    nowMs += 5_000;
    const manualRet = await dualEngine.returnToOrigin({ dutyId: switchCD.duty.id });
    assert.equal(manualRet.duty.status, 'returned');
    assert.equal(dualHarness.successionCalls.length, succCallsBeforeCas + 1);

    // Release stale evaluation -> CAS MUST see 0 rows matched, MUST NOT resurrect duty or auto-return!
    nowMs += 1_000;
    releaseQuotaBarrier();
    await new Promise((r) => setTimeout(r, 50));
    const dutyAfterStale = await store.getDuty(switchCD.duty.id);
    assert.equal(dutyAfterStale?.status, 'returned', 'stale recovery MUST NOT overwrite returned');
    assert.equal(
      dualHarness.successionCalls.length,
      succCallsBeforeCas + 1,
      'stale recovery MUST NOT trigger a second return handover',
    );
    const recoveredEventsAfterCas = dualHarness.emittedEvents
      .slice(emittedBeforeCas)
      .filter((e) => e.type === 'standby.origin_recovered');
    assert.equal(recoveredEventsAfterCas.length, 0, 'CAS miss MUST NOT emit origin_recovered');

    // =========================================================================
    // 4. P1-R5: Cooldown TTL natural expiry event (reason='expired', no remainingPercent)
    //    MUST NOT bypass recoveryMinRemainPct > 0 in auto_idle!
    // =========================================================================
    const expHarness = createMockEngineHarness({ providers, runtimes });
    const expLead = 'codex.exp-lead';
    expHarness.sessions.set(expLead, {
      id: expLead,
      nativeId: expLead,
      agent: 'codex',
      provider: 'corp-primary',
      title: 'Expiry Gate Lead',
      cwd: stateDir,
      updatedAt: new Date(nowMs).toISOString(),
      activity: { state: 'idle' },
    });
    expHarness.setCandidateSession('matter-exp', expLead, 'Expiry Gate Matter');
    const expEngine = new StandbyEngine(store, expHarness.host, { clock: () => nowMs });
    t.after(() => expEngine.close());
    await expEngine.updatePolicy({
      enabled: true,
      hysteresisMinutes: 0,
      recoveryMinRemainPct: 20,
      returnMode: 'auto_idle',
      strictTrustDomain: true,
      priorityPool: [
        {
          id: 'codex:corp-backup',
          label: 'Internal Backup',
          agent: 'codex',
          provider: 'corp-backup',
          trustDomain: 'internal',
        },
      ],
    });
    const expSwitch = await expEngine.manualSwitch({
      sessionId: expLead,
      candidateId: 'codex:corp-backup',
    });

    // Empty quotaOverviewItems + reason='expired' (no remainingPercent) -> MUST defer, NOT auto-return!
    expHarness.quotaOverviewItems = [];
    nowMs += 60_000;
    expEngine.handleEvent({
      cursor: 701,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: { agent: 'codex', provider: 'corp-primary', reason: 'expired' },
    });
    await new Promise((r) => setTimeout(r, 40));
    const dutyAfterExpired = await store.getDuty(expSwitch.duty.id);
    assert.equal(
      dutyAfterExpired?.status,
      'on_duty',
      'P1-R5: reason=expired without remainingPercent MUST NOT bypass recoveryMinRemainPct > 0',
    );
    assert.ok(
      dutyAfterExpired?.nextRecoveryCheckAt,
      'P1-R5: deferred recovery MUST persist nextRecoveryCheckAt',
    );

    // Explicit remainingPercent=75 on quota.channel_recovered -> NOW satisfies >= 20 and auto-returns!
    nowMs += 60_000;
    expEngine.handleEvent({
      cursor: 702,
      source: 'native',
      type: 'quota.channel_recovered',
      agent: 'codex',
      sessionId: 'codex:corp-primary',
      observedAt: new Date(nowMs).toISOString(),
      payload: {
        agent: 'codex',
        provider: 'corp-primary',
        reason: 'expired',
        remainingPercent: 75,
      },
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(
      (await store.getDuty(expSwitch.duty.id))?.status,
      'returned',
      'explicit finite remainingPercent >= threshold must allow auto_idle return',
    );

    // =========================================================================
    // 5. P1-R2: End-to-end Standby startup recovery across derived createOperationId
    //    for BOTH Captain AND Matters (SQLite + PostgreSQL)!
    // =========================================================================
    // 5a. Captain + Standby crash recovery
    let capStore: CaptainStore;
    if (driver === 'sqlite') {
      capStore = new SqliteCaptainStore(join(stateDir, 'cap'));
    } else {
      const pgCap = new PostgresCaptainStore(createPgliteDbContext(pglite!, 'public'));
      await pgCap.init();
      capStore = pgCap;
    }
    t.after(() => capStore.close());

    const capSessGen1 = 'codex.cap-r2-gen1';
    const capSessGen2 = 'codex.cap-r2-gen2';
    const capOps = new Map<string, PluginOperationRecord>();
    let capCreateCount = 0;
    const capSuccessionRegistry = createSessionSuccessionRegistry(() => {});
    const capBridgeHost = {
      ...harness.host,
      workspace: () => ({ id: 'ws-r2', role: 'hub' as const }),
      listRuntimeRoots: () => [{ agent: 'codex', label: 'Codex', root: stateDir }],
      creationCapabilities: () => ({ pierMcp: true }),
      readOperation: async (rid: string) => capOps.get(rid),
      readCreatedSessionId: () => undefined,
      readSession: async (sid: string) => ({
        session: {
          id: sid,
          nativeId: sid,
          agent: 'codex',
          provider: 'corp-primary',
          title: sid,
          cwd: stateDir,
          updatedAt: new Date(nowMs).toISOString(),
          activity: { state: 'idle' as const },
        },
        access: { mode: 'reply' as const },
        acceptsImages: false,
        messages: [],
        turns: [],
      }),
      createSession: async () => {
        capCreateCount += 1;
        return { nativeId: 'unexpected-dup', sessionId: 'unexpected-dup' };
      },
      registerSessionTargetResolver: (
        r: Parameters<NonNullable<PierPluginServerHost['registerSessionTargetResolver']>>[0],
      ) => {
        capSuccessionRegistry.targetResolvers.push({ pluginId: 'captain', item: r });
      },
      resolveSessionTarget: (sid: string) => capSuccessionRegistry.resolveSessionTarget(sid),
      registerSessionSuccessionAdapter: (
        a: Parameters<NonNullable<PierPluginServerHost['registerSessionSuccessionAdapter']>>[0],
      ) => {
        capSuccessionRegistry.successionAdapters.push({ pluginId: 'captain', item: a });
      },
      listSuccessionCandidates: () => capSuccessionRegistry.listSuccessionCandidates(),
      executeSessionSuccession: (input: ExecuteSessionSuccessionInput) =>
        capSuccessionRegistry.executeSessionSuccession(input),
      inspectSessionSuccession: (
        input: Parameters<NonNullable<PierPluginServerHost['inspectSessionSuccession']>>[0],
      ) => capSuccessionRegistry.inspectSessionSuccession(input),
      registerSessionSuccessionVerifier: (
        v: Parameters<NonNullable<PierPluginServerHost['registerSessionSuccessionVerifier']>>[0],
      ) => {
        capSuccessionRegistry.successionVerifiers.push({ pluginId: 'captain', item: v });
      },
      verifySessionSuccession: (
        input: Parameters<NonNullable<PierPluginServerHost['verifySessionSuccession']>>[0],
      ) => capSuccessionRegistry.verifySessionSuccession(input),
    } as unknown as PierPluginServerHost;

    registerCaptainSuccessionAdapter(capBridgeHost, capStore);
    const createdCap = await capStore.createCaptain({
      id: `cap-r2-${driver}`,
      workspaceId: 'ws-r2',
      ownerId: 'admin',
      name: 'R2 Captain',
      agent: 'codex',
      provider: 'corp-primary',
      cwd: stateDir,
      sessionId: capSessGen1,
      generation: 1,
      enabled: true,
    });
    const capPendingReqId = randomUUID();
    const allocCapGen2 = await capStore.allocateNextGeneration({
      captainId: createdCap.id,
      createRequestId: capPendingReqId,
      channelOverride: { agent: 'codex', provider: 'corp-backup', cwd: stateDir },
    });
    assert.equal(allocCapGen2.status, 'allocated');
    const capDerivedOpId = deriveCaptainGenerationCreateOperationId(
      createdCap.id,
      allocCapGen2.generation.generation,
      capPendingReqId,
    );
    capOps.set(capDerivedOpId, {
      requestId: capDerivedOpId,
      sessionId: capSessGen2,
      kind: 'message',
      state: 'completed',
      receipt: { nativeId: capSessGen2, sessionId: capSessGen2, turnId: 'turn-cap-2' },
    });

    const capDutyId = `duty-cap-r2-${driver}`;
    await store.createDuty({
      id: capDutyId,
      matterId: createdCap.id,
      targetKind: 'captain',
      originSessionId: capSessGen1,
      standbySessionId: '',
      originChannelKey: 'codex:corp-primary',
      originLabel: 'Primary',
      standbyChannelKey: 'codex:corp-backup',
      standbyLabel: 'Backup',
      originAgent: 'codex',
      originProvider: 'corp-primary',
      standbyAgent: 'codex',
      standbyProvider: 'corp-backup',
      status: 'switching',
      switchedAt: new Date(nowMs).toISOString(),
      pendingRequestId: capPendingReqId,
      pendingAction: 'switch',
      pendingFromSessionId: capSessGen1,
      pendingTargetChannelKey: 'codex:corp-backup',
      pendingTargetLabel: 'Backup',
      pendingTargetAgent: 'codex',
      pendingTargetProvider: 'corp-backup',
      pendingReason: 'auto_switch',
      updatedAt: new Date(nowMs).toISOString(),
    });

    const capStandbyEngine = new StandbyEngine(store, capBridgeHost, { clock: () => nowMs });
    t.after(() => capStandbyEngine.close());
    const capRec = await capStandbyEngine.recoverPendingSwitches();
    assert.equal(capRec.recovered, 1, 'P1-R2: Captain derived creation must recover & resume');
    assert.equal(capRec.rolledBack, 0);
    assert.equal(capCreateCount, 0, 'P1-R2: recovery resume MUST NOT duplicate createSession');
    const recoveredCapDuty = await store.getDuty(capDutyId);
    assert.equal(recoveredCapDuty?.status, 'on_duty');
    assert.equal(recoveredCapDuty?.standbySessionId, capSessGen2);
    const updatedCap = await capStore.getCaptainById(createdCap.id);
    assert.equal(updatedCap?.generation, 2);
    assert.equal(updatedCap?.sessionId, capSessGen2);

    // 5b. Matters inspectMatterSuccession read-only verification (SQLite + PostgreSQL)
    let mattersStore: MattersStoreLike;
    if (driver === 'sqlite') {
      mattersStore = new MattersStore(join(stateDir, 'matters'));
    } else {
      const pgMatters = new PostgresMattersStore(createPgliteDbContext(pglite!, 'public'));
      await pgMatters.init();
      mattersStore = pgMatters;
    }
    t.after(() => mattersStore.close());

    const m = await mattersStore.createMatter({ title: 'P1-R2 Matter', summary: 'test' });
    const mLead1 = 'codex.matter-r2-lead1';
    const mLead2 = 'codex.matter-r2-lead2';
    await mattersStore.assignSession(m.id, {
      sessionId: mLead1,
      role: 'coordinator',
    });
    const mReqId = randomUUID();
    const mDerivedCreateId = mattersDeterministicUuid(`succession-create:${mReqId}:${mLead1}`);
    const matterOps = new Map<string, PluginOperationRecord>([
      [
        mDerivedCreateId,
        {
          requestId: mDerivedCreateId,
          sessionId: mLead2,
          kind: 'message',
          state: 'completed',
          receipt: { nativeId: mLead2, sessionId: mLead2 },
        },
      ],
    ]);
    const matterInspectHost = {
      ...harness.host,
      readOperation: async (rid: string) => matterOps.get(rid),
      readCreatedSessionId: () => undefined,
    } as unknown as PierPluginServerHost;
    const matterInspectRes = await inspectMatterSuccession(matterInspectHost, mattersStore, {
      requestId: mReqId,
      fromSessionId: mLead1,
      groupId: m.id,
    });
    assert.deepEqual(matterInspectRes, {
      status: 'needs_resume',
      toSessionId: mLead2,
      groupId: m.id,
    });
  });
}

test('Standby REST + CLI + MCP 1:1 integration against live daemon', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-standby-http-'));
  const sessions = new Map<string, NativeSession>();
  let seq = 0;
  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    supportedWireApis: ['openai-responses'],
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
      return s;
    },
    async read(nativeId) {
      const s = await this.lookup(nativeId);
      return {
        session: s,
        messages: [{ id: 'm1', turnId: 't1', role: 'user', text: s.title, at: s.updatedAt }],
        turns: [{ id: 't1', status: 'completed' }],
        access: { mode: 'reply' },
      };
    },
    async create(cwd) {
      seq += 1;
      const nativeId = `gen-${seq}`;
      sessions.set(nativeId, {
        nativeId,
        title: `Coordinator Gen ${seq}`,
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `t-${seq}` };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId, turnId: `turn-${randomUUID().slice(0, 6)}` };
    },
  };
  sessions.set('origin-1', {
    nativeId: 'origin-1',
    title: 'Primary Lead',
    cwd: stateDir,
    updatedAt: new Date().toISOString(),
    activity: { state: 'idle' },
  });

  const service = new PierService([{ adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin({ coalesceMs: 20 }), createStandbyPlugin()],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const pierClient = new PierClient({ baseUrl, token: journal.token });
  const standbyClient = new StandbyClient(pierClient);
  const matters = new MattersClient(pierClient);

  t.after(async () => {
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  // Add a proxy provider so we have 2 distinct channels (native + backup-proxy)
  await pierClient.requestJson('/api/providers/backup-proxy', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      label: 'Backup Proxy',
      wireApi: 'openai-responses',
      baseUrl: 'https://backup.example.test/v1',
      defaultModel: 'gpt-5-backup',
    }),
  });

  const listed = (await service.list()).sessions;
  const originId = listed.find((s) => s.nativeId === 'origin-1')!.id;
  const matter = await matters.createMatter({ title: 'Platform Ops' });
  await matters.assignSessionMatter(matter.id, {
    sessionId: originId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });

  // REST candidates discovery
  const cands = await standbyClient.listCandidates();
  assert.ok(
    cands.candidates.some((c) => c.provider === 'backup-proxy'),
    'expected dynamically discovered backup-proxy candidate',
  );

  // CLI 1:1 regression: policy, candidates, switch, status, return
  const standbyRequire = createRequire(new URL('../plugins/standby/package.json', import.meta.url));
  const { Command: CommanderCommand } = standbyRequire('commander') as {
    Command: new () => {
      exitOverride(): void;
      parseAsync(argv: string[]): Promise<unknown>;
    };
  };
  const program = new CommanderCommand();
  program.exitOverride();
  registerCli({
    program,
    client: () => pierClient,
    config: { port: 0, state: stateDir, baseUrl },
    output: (val) => console.log(JSON.stringify(val, null, 2)),
    pluginDataDir: (id) => join(stateDir, 'plugin-data', id),
    options: {},
    env: process.env,
  });

  const origLog = console.log;
  const captured: string[] = [];
  console.log = (...args: unknown[]) => captured.push(args.map(String).join(' '));
  try {
    await program.parseAsync([
      'node',
      'pier',
      'standby',
      'policy',
      '--enable',
      '--hysteresis-minutes',
      '0',
      '--json',
    ]);
    const policyJson = JSON.parse(captured.pop()!);
    assert.equal(policyJson.enabled, true);
    assert.equal(policyJson.hysteresisMinutes, 0);

    await program.parseAsync(['node', 'pier', 'standby', 'candidates', '--json']);
    const candsJson = JSON.parse(captured.pop()!);
    assert.ok(candsJson.candidates.length >= 2);

    await program.parseAsync([
      'node',
      'pier',
      'standby',
      'switch',
      '--session',
      originId,
      '--candidate',
      'codex:backup-proxy',
      '--json',
    ]);
    const switchJson = JSON.parse(captured.pop()!);
    assert.equal(switchJson.duty.status, 'on_duty');
    assert.equal(switchJson.duty.standbyProvider, 'backup-proxy');

    await program.parseAsync(['node', 'pier', 'standby', 'status', '--json']);
    const statusJson = JSON.parse(captured.pop()!);
    assert.equal(statusJson.activeDuties.length, 1);

    // MCP 1:1 tools check (standby_status + standby_return)
    const toolCtx = {
      request: async <T = Record<string, unknown>>(req: {
        method: string;
        url: string;
        payload?: unknown;
      }): Promise<T> => {
        return pierClient.requestJson<T>(req.url, {
          method: req.method,
          ...(req.payload !== undefined && {
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(req.payload),
          }),
        });
      },
    };
    const statusTool = standbyTools.find((tool) => tool.name === 'standby_status')!;
    const returnTool = standbyTools.find((tool) => tool.name === 'standby_return')!;
    const mcpStatus = (await statusTool.handler({}, toolCtx as never)) as {
      activeDuties: Array<{ id: string }>;
      candidates: unknown[];
    };
    assert.equal(mcpStatus.activeDuties.length, 1);
    assert.ok(mcpStatus.candidates.length >= 2);

    const mcpReturn = (await returnTool.handler(
      { dutyId: switchJson.duty.id },
      toolCtx as never,
    )) as { duty: { status: string }; newSessionId: string };
    assert.equal(mcpReturn.duty.status, 'returned');
    assert.ok(mcpReturn.newSessionId);
  } finally {
    console.log = origLog;
  }
});
