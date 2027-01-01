import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { createSessionSuccessionRegistry } from '../../../apps/daemon/src/session-target-redirect.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { ProviderStore } from '../../../apps/daemon/src/provider-store.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  createCaptainPlugin,
  type CaptainStore,
} from '../src/index.ts';
import { deriveCaptainGenerationCreateOperationId } from '../src/self-handover-helpers.ts';
import { registerCaptainSuccessionAdapter } from '../src/succession-adapter.ts';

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

function createSuccessionHarnessHost(options: {
  stateDir: string;
  operations: Map<string, PluginOperationRecord>;
  createdCalls: Array<{
    agent: string;
    cwd: string;
    requestId: string;
    settings?: Record<string, unknown>;
  }>;
  nextSessionId: () => string;
}) {
  const registry = createSessionSuccessionRegistry(() => undefined);
  const host = {
    stateDir: options.stateDir,
    options: Object.freeze({}),
    workspace: () => ({ id: 'ws-cap-test', role: 'hub' as const }),
    onWorkspaceChange: () => () => undefined,
    captureSubject: () => ({ id: 'admin', role: 'admin' as const }),
    requestAs: async () => {
      throw new Error('not_used');
    },
    watchEvents: () => () => undefined,
    registerAgentTool: () => undefined,
    registerRoutes: () => undefined,
    registerWebSocket: () => {
      throw new Error('not_used');
    },
    issueStreamTicket: () => {
      throw new Error('not_used');
    },
    consumeStreamTicket: () => undefined,
    listDevices: async () => [],
    getWorkspaceRole: async () => ({ role: 'hub' as const }),
    callDevicePlugin: async () => {
      throw new Error('not_used');
    },
    openDeviceStream: async () => {
      throw new Error('not_used');
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listProviders: () => [],
    listRuntimeRoots: () => [],
    registerAttentionProvider: () => undefined,
    registerSessionTargetResolver: (
      resolver: Parameters<NonNullable<PierPluginServerHost['registerSessionTargetResolver']>>[0],
    ) => {
      registry.targetResolvers.push({ pluginId: 'captain', item: resolver });
    },
    resolveSessionTarget: (sessionId: string) => registry.resolveSessionTarget(sessionId),
    registerSessionSuccessionAdapter: (
      adapter: Parameters<NonNullable<PierPluginServerHost['registerSessionSuccessionAdapter']>>[0],
    ) => {
      registry.successionAdapters.push({ pluginId: 'captain', item: adapter });
    },
    listSuccessionCandidates: () => registry.listSuccessionCandidates(),
    executeSessionSuccession: (
      input: Parameters<NonNullable<PierPluginServerHost['executeSessionSuccession']>>[0],
    ) => registry.executeSessionSuccession(input),
    registerSessionSuccessionVerifier: (
      verifier: Parameters<
        NonNullable<PierPluginServerHost['registerSessionSuccessionVerifier']>
      >[0],
    ) => {
      registry.successionVerifiers.push({ pluginId: 'captain', item: verifier });
    },
    verifySessionSuccession: (
      input: Parameters<NonNullable<PierPluginServerHost['verifySessionSuccession']>>[0],
    ) => registry.verifySessionSuccession(input),
    emitPluginEvent: () => undefined,
    onEvent: () => () => undefined,
    onHumanSend: () => () => undefined,
    onHumanSendLifecycle: () => () => undefined,
    readOperation: async (requestId: string) => options.operations.get(requestId),
    onSessionCreated: () => () => undefined,
    registerCreatePromptContributor: () => undefined,
    registerSendPromptContributor: () => undefined,
    notifyWorkspaceChange: () => undefined,
    listSessions: async () => ({ sessions: [], issues: [] }),
    readSession: async (sessionId: string) => ({
      session: {
        id: sessionId,
        agent: 'codex',
        nativeId: sessionId,
        title: sessionId,
        cwd: '/tmp',
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' as const },
      acceptsImages: false,
      messages: [],
      turns: [],
      approvals: [],
      pendingQuestions: [],
    }),
    readSessionConfiguration: async () => {
      throw new Error('not_used');
    },
    creationCapabilities: () => ({ pierMcp: true }),
    permissionModes: () => [],
    sendSystemMessage: async () => ({ nativeId: 'unused' }),
    createSession: async (input: {
      agent: string;
      cwd: string;
      requestId: string;
      settings?: Record<string, unknown>;
    }) => {
      const existing = options.operations.get(input.requestId);
      if (existing?.state === 'completed' && existing.receipt) {
        return existing.receipt;
      }
      const sessionId = options.nextSessionId();
      options.createdCalls.push({
        agent: input.agent,
        cwd: input.cwd,
        requestId: input.requestId,
        ...(input.settings && { settings: { ...input.settings } }),
      });
      const receipt = { nativeId: sessionId, sessionId, turnId: `turn-${sessionId}` };
      options.operations.set(input.requestId, {
        requestId: input.requestId,
        sessionId,
        state: 'completed',
        receipt,
      });
      return receipt;
    },
    log: () => undefined,
  } as unknown as PierPluginServerHost;

  return { host, registry };
}

async function runCaptainSuccessionSymmetrySuite(
  backend: 'SQLite' | 'PGlite / PostgreSQL',
  createEnv: () => Promise<{
    stateDir: string;
    store: CaptainStore;
    reopen: () => Promise<CaptainStore>;
    cleanup: () => Promise<void>;
  }>,
) {
  test(`Captain SessionTargetResolver, channel override persistence, restart recovery, and readOperation idempotency (${backend})`, async () => {
    const env = await createEnv();
    let store = env.store;
    try {
      const operations = new Map<string, PluginOperationRecord>();
      const createdCalls: Array<{
        agent: string;
        cwd: string;
        requestId: string;
        settings?: Record<string, unknown>;
      }> = [];
      let seq = 1;
      const makeHost = () =>
        createSuccessionHarnessHost({
          stateDir: env.stateDir,
          operations,
          createdCalls,
          nextSessionId: () => `cap-sess-gen${++seq}`,
        });

      const h1 = makeHost();
      registerCaptainSuccessionAdapter(h1.host, store);

      const cap = await store.createCaptain({
        workspaceId: 'ws-cap-test',
        ownerId: 'admin',
        id: 'cap-standby',
        name: 'Standby Captain',
        agent: 'agy',
        provider: 'native',
        model: 'agy-flagship',
        cwd: '/tmp/cap-initial',
        sessionId: 'cap-sess-gen1',
        generation: 1,
      });
      await store.createGeneration({
        captainId: cap.id,
        generation: 1,
        createRequestId: randomUUID(),
        sessionId: 'cap-sess-gen1',
        state: 'active',
        seededAt: new Date().toISOString(),
      });

      // Active generation must not redirect (zero self-loop).
      assert.equal(await h1.registry.resolveSessionTarget('cap-sess-gen1'), undefined);

      // Cutover 1: Gen 1 (agy/native) -> Gen 2 (codex/standby-proxy/gpt-standby/high/full-access).
      const reqGen2 = randomUUID();
      const res2 = await h1.registry.executeSessionSuccession({
        fromSessionId: 'cap-sess-gen1',
        reason: 'escape',
        requestId: reqGen2,
        targetOverride: {
          agent: 'codex',
          provider: 'standby-proxy',
          model: 'gpt-standby',
          effort: 'high',
          permissionMode: 'full-access',
          cwd: '/tmp/cap-standby-cwd',
        },
      });
      assert.equal(res2.toSessionId, 'cap-sess-gen2');
      assert.equal(createdCalls.length, 1);
      assert.equal(createdCalls[0]!.agent, 'codex');
      assert.equal(createdCalls[0]!.cwd, '/tmp/cap-standby-cwd');
      assert.deepEqual(createdCalls[0]!.settings, {
        provider: 'standby-proxy',
        model: 'gpt-standby',
        effort: 'high',
        permissionMode: 'full-access',
      });

      // Verify post-succession integrity checks pass.
      const verify2 = await h1.registry.verifySessionSuccession({
        fromSessionId: 'cap-sess-gen1',
        toSessionId: 'cap-sess-gen2',
      });
      assert.equal(verify2.ok, true);
      assert.equal(verify2.checks.length, 3);

      // Idempotent replay of reqGen2 must NOT create another session.
      const replay2 = await h1.registry.executeSessionSuccession({
        fromSessionId: 'cap-sess-gen1',
        reason: 'escape',
        requestId: reqGen2,
      });
      assert.equal(replay2.toSessionId, 'cap-sess-gen2');
      assert.equal(replay2.alreadyCompleted, true);
      assert.equal(createdCalls.length, 1);

      // Restart recovery: reopen a fresh store + fresh registry and verify persisted overrides & 1-hop redirect.
      await store.close();
      store = await env.reopen();
      const h2 = makeHost();
      registerCaptainSuccessionAdapter(h2.host, store);

      const restored = await store.getCaptainById(cap.id);
      assert.equal(restored?.sessionId, 'cap-sess-gen2');
      assert.equal(restored?.generation, 2);
      assert.equal(restored?.agent, 'codex');
      assert.equal(restored?.provider, 'standby-proxy');
      assert.equal(restored?.model, 'gpt-standby');
      assert.equal(restored?.effort, 'high');
      assert.equal(restored?.permissionMode, 'full-access');
      assert.equal(restored?.cwd, '/tmp/cap-standby-cwd');

      const redirect1To2 = await h2.registry.resolveSessionTarget('cap-sess-gen1');
      assert.deepEqual(redirect1To2, {
        targetSessionId: 'cap-sess-gen2',
        reason: 'captain_generation_handover',
        hops: 1,
        chain: ['cap-sess-gen1', 'cap-sess-gen2'],
      });
      assert.equal(await h2.registry.resolveSessionTarget('cap-sess-gen2'), undefined);

      // Cutover 2: Gen 2 -> Gen 3 (crash-recovery simulation via readOperation).
      // Simulate process crash AFTER host.createSession succeeded & generation row was in 'starting',
      // BEFORE store.updateCaptain committed.
      const reqGen3 = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 3,
        createRequestId: reqGen3,
        state: 'starting',
        channelOverride: {
          agent: 'claude',
          provider: 'backup-claude',
          model: 'claude-backup',
          effort: 'medium',
          permissionMode: 'plan',
          cwd: '/tmp/cap-gen3-cwd',
        },
      });
      const opGen3 = deriveCaptainGenerationCreateOperationId(cap.id, 3, reqGen3);
      operations.set(opGen3, {
        requestId: opGen3,
        sessionId: 'cap-sess-gen3-recovered',
        state: 'completed',
        receipt: {
          nativeId: 'cap-sess-gen3-recovered',
          sessionId: 'cap-sess-gen3-recovered',
          turnId: 'turn-gen3',
        },
      });

      // Retry without re-supplying targetOverride: must recover sessionId from readOperation
      // with ZERO duplicate createSession calls and persist the saved channelOverride!
      const res3 = await h2.registry.executeSessionSuccession({
        fromSessionId: 'cap-sess-gen2',
        reason: 'escape',
        requestId: reqGen3,
      });
      assert.equal(res3.toSessionId, 'cap-sess-gen3-recovered');
      assert.equal(
        createdCalls.length,
        1,
        'readOperation recovery must not duplicate createSession',
      );

      // Both Gen 1 and Gen 2 now resolve in strictly 1 hop to Gen 3; Gen 3 does not loop!
      const redirect1To3 = await h2.registry.resolveSessionTarget('cap-sess-gen1');
      assert.deepEqual(redirect1To3, {
        targetSessionId: 'cap-sess-gen3-recovered',
        reason: 'captain_generation_handover',
        hops: 1,
        chain: ['cap-sess-gen1', 'cap-sess-gen3-recovered'],
      });
      const redirect2To3 = await h2.registry.resolveSessionTarget('cap-sess-gen2');
      assert.deepEqual(redirect2To3, {
        targetSessionId: 'cap-sess-gen3-recovered',
        reason: 'captain_generation_handover',
        hops: 1,
        chain: ['cap-sess-gen2', 'cap-sess-gen3-recovered'],
      });
      assert.equal(await h2.registry.resolveSessionTarget('cap-sess-gen3-recovered'), undefined);

      // Verify Gen 3 channel overrides survive another store restart.
      await store.close();
      store = await env.reopen();
      const restoredGen3 = await store.getCaptainById(cap.id);
      assert.equal(restoredGen3?.sessionId, 'cap-sess-gen3-recovered');
      assert.equal(restoredGen3?.generation, 3);
      assert.equal(restoredGen3?.agent, 'claude');
      assert.equal(restoredGen3?.provider, 'backup-claude');
      assert.equal(restoredGen3?.model, 'claude-backup');
      assert.equal(restoredGen3?.effort, 'medium');
      assert.equal(restoredGen3?.permissionMode, 'plan');
      assert.equal(restoredGen3?.cwd, '/tmp/cap-gen3-cwd');

      // Scenario C: Persisted starting generation with readOperation returning delivery_unknown blocks duplicate createSession.
      const h3 = makeHost();
      registerCaptainSuccessionAdapter(h3.host, store);
      const unknownReqId = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 4,
        createRequestId: unknownReqId,
        state: 'starting',
      });
      const unknownOpId = deriveCaptainGenerationCreateOperationId(cap.id, 4, unknownReqId);
      operations.set(unknownOpId, {
        requestId: unknownOpId,
        sessionId: '',
        state: 'unknown',
      });
      await assert.rejects(
        () =>
          h3.registry.executeSessionSuccession({
            fromSessionId: 'cap-sess-gen3-recovered',
            reason: 'escape',
            requestId: unknownReqId,
          }),
        (err: unknown) => err instanceof PierError && err.code === 'delivery_unknown',
      );
      assert.equal(createdCalls.length, 1);
    } finally {
      await store.close();
      await env.cleanup();
    }
  });
}

await runCaptainSuccessionSymmetrySuite('SQLite', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-captain-standby-sqlite-'));
  const store = new SqliteCaptainStore(stateDir);
  return {
    stateDir,
    store,
    async reopen() {
      return new SqliteCaptainStore(stateDir);
    },
    async cleanup() {
      await rm(stateDir, { recursive: true, force: true });
    },
  };
});

await runCaptainSuccessionSymmetrySuite('PGlite / PostgreSQL', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-captain-standby-pg-'));
  const pglite = new PGlite();
  await pglite.waitReady;
  const dbCtx = createPgliteDbContext(pglite);
  const store = new PostgresCaptainStore(dbCtx);
  await store.init();
  return {
    stateDir,
    store,
    async reopen() {
      const next = new PostgresCaptainStore(dbCtx);
      await next.init();
      return next;
    },
    async cleanup() {
      await pglite.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
});

test('Daemon E2E: sendSystemMessage to a retired Captain session transparently redirects 1 hop to active Captain', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-captain-redirect-e2e-'));
  const workDir = await mkdtemp(join(tmpdir(), 'pier-captain-redirect-work-'));
  t.after(async () => {
    await rm(stateDir, { recursive: true, force: true });
    await rm(workDir, { recursive: true, force: true });
  });

  const sessions = new Map<string, NativeSession>();
  const deliveredSends: Array<{ nativeId: string; text: string }> = [];
  let createdSeq = 0;

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions.values()];
    },
    async lookup(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('session_not_found');
      return s;
    },
    async read(nativeId) {
      const s = sessions.get(nativeId);
      if (!s) throw new Error('session_not_found');
      return {
        session: s,
        access: { mode: 'reply' as const },
        messages: [],
      };
    },
    async create(cwd, text) {
      const nativeId = `cap-native-${++createdSeq}`;
      sessions.set(nativeId, {
        nativeId,
        cwd,
        title: text.slice(0, 40),
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId, turnId: `turn-${nativeId}` };
    },
    async send(nativeId, text) {
      deliveredSends.push({ nativeId, text });
      return { nativeId, turnId: `send-${deliveredSends.length}` };
    },
    async observe() {
      return () => undefined;
    },
  };

  let observerHost: PierPluginServerHost | undefined;
  const probePlugin = {
    protocolVersion: 1 as const,
    id: 'test-captain-redirect-probe',
    name: 'Test Captain Redirect Probe',
    server(host: PierPluginServerHost) {
      observerHost = host;
    },
  };

  const service = new PierService(
    [{ source: 'codex.000000000000000000000001', label: 'Codex', adapter }],
    () => true,
  );
  const journal = new SendJournal(stateDir);
  const providers = new ProviderStore(stateDir, {});
  const app = buildServer({
    service,
    journal,
    providers,
    plugins: [createCaptainPlugin(), probePlugin],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  t.after(() => app.close());

  const authHeaders = {
    Authorization: `Bearer ${journal.token}`,
    'Content-Type': 'application/json',
  };
  const startRes = await fetch(`${baseUrl}/api/plugins/captain/captains/start`, {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      id: 'cap-e2e',
      name: 'E2E Captain',
      agent: 'codex',
      cwd: workDir,
      requestId: randomUUID(),
    }),
  });
  assert.equal(startRes.status, 200);
  const started = (await startRes.json()) as { sessionId: string };
  assert.ok(started.sessionId);

  assert.ok(observerHost?.executeSessionSuccession);
  const cutover = await observerHost.executeSessionSuccession({
    fromSessionId: started.sessionId,
    reason: 'escape',
    requestId: randomUUID(),
    targetOverride: {
      agent: 'codex',
      cwd: workDir,
    },
  });
  assert.ok(cutover.toSessionId);
  assert.notEqual(cutover.toSessionId, started.sessionId);

  // Non-human system message addressed to retired Gen 1 must land on active Gen 2 in 1 hop.
  const receipt = await observerHost.sendSystemMessage(
    started.sessionId,
    'System escalation for retired captain',
    randomUUID(),
  );
  assert.equal(receipt.redirectedFromSessionId, started.sessionId);
  assert.equal(receipt.redirectedToSessionId, cutover.toSessionId);
  assert.equal(deliveredSends.length, 1);
  assert.equal(deliveredSends[0]!.nativeId, 'cap-native-2');
  assert.match(deliveredSends[0]!.text, /自动转投/);
  assert.match(deliveredSends[0]!.text, /System escalation for retired captain/);
});
