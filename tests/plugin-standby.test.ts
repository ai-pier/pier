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
  type RuntimeSource,
  type Session,
} from '../packages/core/src/index.ts';
import type {
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionSuccessionCandidate,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  createStandbyPlugin,
  PostgresStandbyStore,
  registerCli,
  SqliteStandbyStore,
  StandbyClient,
  StandbyEngine,
  standbyTools,
  type StandbyStoreLike,
} from '../plugins/standby/src/index.ts';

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
  exhaustions: Array<{
    agent: string;
    providerId: string;
    observedAt: string;
    expiresAt: string;
    code?: string;
  }>;
  successionCalls: ExecuteSessionSuccessionInput[];
  emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }>;
  setCandidateSession(matterId: string, sessionId: string, title?: string): void;
  setSessionRunning(sessionId: string, running: boolean): void;
}

function createMockEngineHarness(opts: {
  providers: ProviderProfile[];
  runtimes: RuntimeSource[];
}): MockEngineHarness {
  const sessions = new Map<string, Session & { running?: boolean }>();
  const candidates = new Map<string, SessionSuccessionCandidate>();
  const exhaustions: MockEngineHarness['exhaustions'] = [];
  const successionCalls: ExecuteSessionSuccessionInput[] = [];
  const emittedEvents: MockEngineHarness['emittedEvents'] = [];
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
    registerAttentionProvider() {},
    listSuccessionCandidates: async () => [...candidates.values()],
    readSessionTopology: async () =>
      new Map(
        [...candidates.values()].map((c) => [
          c.sessionId,
          { groupId: c.groupId, role: 'coordinator' as const },
        ]),
      ),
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
    readOperation: async () => undefined,
    onSessionCreated: () => () => {},
    registerCreatePromptContributor() {},
    registerSendPromptContributor() {},
    notifyWorkspaceChange() {},
    listSessions: async () => ({ sessions: [...sessions.values()], issues: [] }),
    async readSession(sessionId: string) {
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
      return { sessionId, requestId: input.requestId, accepted: true };
    },
    log() {},
  } as unknown as PierPluginServerHost;

  return {
    host,
    sessions,
    exhaustions,
    successionCalls,
    emittedEvents,
    setCandidateSession,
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
