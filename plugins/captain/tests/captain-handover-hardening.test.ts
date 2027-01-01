import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type ChannelQuotaExhaustion,
  type Detail,
  type Receipt,
  type Session,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { createSessionSuccessionRegistry } from '../../../apps/daemon/src/session-target-redirect.ts';
import { PostgresCaptainStore, SqliteCaptainStore, type CaptainStore } from '../src/index.ts';
import { buildOpsAclContext } from '../src/schemas-ops.ts';
import { deterministicHandoverUuid } from '../src/schemas-ops-handover.ts';
import { deriveCaptainGenerationCreateOperationId } from '../src/self-handover-helpers.ts';
import {
  runHandoverLead,
  type HandoverOpsCtx,
  type HandoverOpsDeps,
} from '../src/service-ops-handover.ts';
import { executeCaptainSelfHandover } from '../src/service-self-handover.ts';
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

function makeDetail(
  sessionId: string,
  state: Session['activity']['state'] = 'idle',
  extra?: {
    approvals?: Detail['approvals'];
    pendingQuestions?: Detail['pendingQuestions'];
    turns?: Detail['turns'];
    lastFailure?: Detail['lastFailure'];
  },
): Detail {
  return {
    session: {
      id: sessionId,
      agent: 'codex',
      nativeId: sessionId,
      title: sessionId,
      cwd: '/tmp/captain-hardening',
      updatedAt: new Date().toISOString(),
      activity: { state },
      ...(extra?.lastFailure && { lastFailure: extra.lastFailure }),
    },
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
    turns: extra?.turns ?? [],
    approvals: extra?.approvals ?? [],
    pendingQuestions: extra?.pendingQuestions ?? [],
    ...(extra?.lastFailure && { lastFailure: extra.lastFailure }),
  };
}

function createHardeningHost(options: {
  stateDir: string;
  operations: Map<string, PluginOperationRecord>;
  readOperationCalls: string[];
  createdCalls: Array<{ agent: string; cwd: string; requestId: string }>;
  sessionDetails: Map<string, Detail | Error>;
  quotaExhaustions?: ChannelQuotaExhaustion[];
  onCreateSession?: (input: {
    agent: string;
    cwd: string;
    requestId: string;
  }) => Promise<Receipt> | Receipt;
  nextSessionId: () => string;
}) {
  const registry = createSessionSuccessionRegistry(() => undefined);
  const host = {
    stateDir: options.stateDir,
    options: Object.freeze({}),
    workspace: () => ({ id: 'ws-hardening', role: 'hub' as const }),
    onWorkspaceChange: () => () => undefined,
    captureSubject: () => ({ id: 'admin', role: 'admin' as const }),
    requestAs: async (_subject: unknown, req: { method: string; url: string }) => {
      const m = /^\/api\/sessions\/([^?]+)/.exec(req.url);
      if (m) {
        const sid = decodeURIComponent(m[1]!);
        const found = options.sessionDetails.get(sid);
        if (found instanceof Error) throw found;
        return found ?? makeDetail(sid, 'idle');
      }
      throw new Error(`unexpected requestAs ${req.method} ${req.url}`);
    },
    getRequestPrincipal: () => ({ id: 'admin', role: 'admin' as const }),
    listRuntimeRoots: () => [{ agent: 'codex', label: 'Codex', root: options.stateDir }],
    listQuotaExhaustions: () => options.quotaExhaustions ?? [],
    creationCapabilities: () => ({ pierMcp: true }),
    readOperation: async (requestId: string) => {
      options.readOperationCalls.push(requestId);
      return options.operations.get(requestId);
    },
    readSession: async (sessionId: string) => {
      const found = options.sessionDetails.get(sessionId);
      if (found instanceof Error) throw found;
      return found ?? makeDetail(sessionId, 'idle');
    },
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
    inspectSessionSuccession: (
      input: Parameters<NonNullable<PierPluginServerHost['inspectSessionSuccession']>>[0],
    ) => registry.inspectSessionSuccession(input),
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
    createSession: async (input: { agent: string; cwd: string; requestId: string }) => {
      options.createdCalls.push({
        agent: input.agent,
        cwd: input.cwd,
        requestId: input.requestId,
      });
      if (options.onCreateSession) {
        return options.onCreateSession(input);
      }
      const existing = options.operations.get(input.requestId);
      if (existing?.state === 'completed' && existing.receipt) {
        return existing.receipt;
      }
      const sessionId = options.nextSessionId();
      const receipt: Receipt = {
        nativeId: sessionId,
        sessionId,
        turnId: `turn-${sessionId}`,
      };
      options.operations.set(input.requestId, {
        requestId: input.requestId,
        sessionId,
        kind: 'message',
        state: 'completed',
        receipt,
      });
      return receipt;
    },
    log: () => undefined,
  } as unknown as PierPluginServerHost;
  return { host, registry };
}

async function runHardeningSymmetrySuite(
  backend: 'SQLite' | 'PGlite / PostgreSQL',
  createEnv: () => Promise<{
    stateDir: string;
    store: CaptainStore;
    cleanup: () => Promise<void>;
  }>,
) {
  test(`P0-1 + P1-1 + P1-2 + P1-4 + P1-7 Captain handover hardening (${backend})`, async () => {
    const env = await createEnv();
    const { store, stateDir } = env;
    try {
      // =========================================================================
      // 1. P0-1: Unrelated completed operation requestId MUST NEVER be bound
      //    as a new Captain generation or bypass quiet-window guards.
      // =========================================================================
      const operations = new Map<string, PluginOperationRecord>();
      const readOperationCalls: string[] = [];
      const createdCalls: Array<{ agent: string; cwd: string; requestId: string }> = [];
      const sessionDetails = new Map<string, Detail | Error>();
      const quotaExhaustions: ChannelQuotaExhaustion[] = [];
      let seq = 1;
      let createOverride:
        | ((input: { agent: string; cwd: string; requestId: string }) => Promise<Receipt> | Receipt)
        | undefined;

      const { host, registry } = createHardeningHost({
        stateDir,
        operations,
        readOperationCalls,
        createdCalls,
        sessionDetails,
        quotaExhaustions,
        onCreateSession: (input) => (createOverride ? createOverride(input) : defaultCreate(input)),
        nextSessionId: () => `codex.hardening.gen${++seq}`,
      });
      const defaultCreate = (input: { agent: string; cwd: string; requestId: string }): Receipt => {
        const sid = `codex.hardening.gen${++seq}`;
        const receipt: Receipt = { nativeId: sid, sessionId: sid, turnId: `turn-${sid}` };
        operations.set(input.requestId, {
          requestId: input.requestId,
          sessionId: sid,
          kind: 'message',
          state: 'completed',
          receipt,
        });
        return receipt;
      };
      registerCaptainSuccessionAdapter(host, store);

      const cap = await store.createCaptain({
        workspaceId: 'ws-hardening',
        ownerId: 'admin',
        id: 'cap-hardening',
        name: 'Hardening Captain',
        agent: 'codex',
        provider: 'primary-proxy',
        model: 'gpt-primary',
        cwd: stateDir,
        sessionId: 'codex.hardening.gen1',
        generation: 1,
      });
      await store.createGeneration({
        captainId: cap.id,
        generation: 1,
        createRequestId: randomUUID(),
        sessionId: 'codex.hardening.gen1',
        state: 'active',
        seededAt: new Date().toISOString(),
      });

      // Plant an unrelated completed global operation with attacker's sessionId.
      const unrelatedReqId = randomUUID();
      operations.set(unrelatedReqId, {
        requestId: unrelatedReqId,
        sessionId: 'codex.attacker.unrelated-session',
        kind: 'message',
        state: 'completed',
        receipt: {
          nativeId: 'unrelated-session',
          sessionId: 'codex.attacker.unrelated-session',
          turnId: 'turn-attacker',
        },
      });

      // While Captain Gen 1 is running, passing unrelatedReqId MUST still hit quiet window
      // and MUST NOT call host.readOperation(unrelatedReqId)!
      sessionDetails.set('codex.hardening.gen1', makeDetail('codex.hardening.gen1', 'running'));
      await assert.rejects(
        () =>
          executeCaptainSelfHandover(
            { host, store },
            {
              captain: cap,
              mode: 'user_rest',
              subject: { id: 'admin', role: 'admin' },
              input: { requestId: unrelatedReqId },
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );
      assert.equal(
        readOperationCalls.includes(unrelatedReqId),
        false,
        'P0-1: must NEVER query global host.readOperation(requestId) before a captain generation exists',
      );

      // Once idle, passing unrelatedReqId MUST allocate Gen 2 with a derived createOperationId
      // distinct from unrelatedReqId and create a brand-new Captain session (never binding attacker's session!).
      sessionDetails.set('codex.hardening.gen1', makeDetail('codex.hardening.gen1', 'idle'));
      const p0Res = await executeCaptainSelfHandover(
        { host, store },
        {
          captain: cap,
          mode: 'user_rest',
          subject: { id: 'admin', role: 'admin' },
          input: { requestId: unrelatedReqId },
        },
      );
      assert.ok(p0Res);
      assert.notEqual(p0Res.toSessionId, 'codex.attacker.unrelated-session');
      assert.equal(p0Res.toGeneration, 2);
      assert.equal(createdCalls.length, 1);
      assert.notEqual(createdCalls[0]!.requestId, unrelatedReqId);
      assert.equal(
        createdCalls[0]!.requestId,
        deriveCaptainGenerationCreateOperationId(cap.id, 2, unrelatedReqId),
      );
      assert.equal(readOperationCalls.includes(unrelatedReqId), false);

      const gen2SessionId = p0Res.toSessionId;
      sessionDetails.set(gen2SessionId, makeDetail(gen2SessionId, 'idle'));

      // Also verify recovery rejects non-creation operation kinds (e.g., 'approval').
      const poisonedReqId = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 3,
        createRequestId: poisonedReqId,
        state: 'starting',
      });
      const poisonedOpId = deriveCaptainGenerationCreateOperationId(cap.id, 3, poisonedReqId);
      operations.set(poisonedOpId, {
        requestId: poisonedOpId,
        sessionId: 'codex.attacker.approval-op',
        kind: 'approval',
        state: 'completed',
        receipt: { nativeId: 'x', sessionId: 'codex.attacker.approval-op' },
      });
      await assert.rejects(
        async () =>
          executeCaptainSelfHandover(
            { host, store },
            {
              captain: (await store.getCaptainById(cap.id))!,
              mode: 'user_rest',
              subject: { id: 'admin', role: 'admin' },
              input: { requestId: poisonedReqId },
            },
          ),
        (err: unknown) =>
          err instanceof PierError && err.code === 'captain_succession_identity_mismatch',
      );
      // Poisoned Gen 3 was marked failed, clearing the way for P1-1 test!
      const gen3AfterReject = await store.getGenerationByRequestId(poisonedReqId);
      assert.equal(gen3AfterReject?.state, 'failed');

      // =========================================================================
      // 2. P1-1: Pre-delivery creation failure marks Gen N as failed without
      //    permanently blocking subsequent retries (allocates MAX + 1).
      // =========================================================================
      const failReqId = randomUUID();
      createOverride = () => {
        throw new PierError('invalid_request', 'simulated pre-delivery rejection', 400);
      };
      await assert.rejects(
        async () =>
          executeCaptainSelfHandover(
            { host, store },
            {
              captain: (await store.getCaptainById(cap.id))!,
              mode: 'user_rest',
              subject: { id: 'admin', role: 'admin' },
              input: { requestId: failReqId },
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'invalid_request',
      );
      createOverride = undefined;

      const failedGen4 = await store.getGenerationByRequestId(failReqId);
      assert.equal(failedGen4?.generation, 4);
      assert.equal(failedGen4?.state, 'failed');
      assert.equal((await store.getCaptainById(cap.id))?.generation, 2);

      // Replaying the failed requestId fails deterministically with 409.
      await assert.rejects(
        async () =>
          executeCaptainSelfHandover(
            { host, store },
            {
              captain: (await store.getCaptainById(cap.id))!,
              mode: 'user_rest',
              subject: { id: 'admin', role: 'admin' },
              input: { requestId: failReqId },
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'captain_succession_failed',
      );

      // Retrying with a NEW requestId atomically allocates Gen 5 (MAX + 1) with zero PK collision!
      const retryReqId = randomUUID();
      const p11Res = await executeCaptainSelfHandover(
        { host, store },
        {
          captain: (await store.getCaptainById(cap.id))!,
          mode: 'user_rest',
          subject: { id: 'admin', role: 'admin' },
          input: { requestId: retryReqId },
        },
      );
      assert.ok(p11Res);
      assert.equal(p11Res.fromGeneration, 2);
      assert.equal(p11Res.toGeneration, 5);
      const allGensAfterP11 = await store.listGenerations(cap.id);
      assert.equal(allGensAfterP11.find((g) => g.generation === 2)?.state, 'retired');
      assert.equal(allGensAfterP11.find((g) => g.generation === 4)?.state, 'failed');
      assert.equal(allGensAfterP11.find((g) => g.generation === 5)?.state, 'active');

      const gen5SessionId = p11Res.toSessionId;
      sessionDetails.set(gen5SessionId, makeDetail(gen5SessionId, 'idle'));

      // Verify in-flight starting generation blocks overlapping allocation with delivery_unknown.
      const inFlightReqId = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 6,
        createRequestId: inFlightReqId,
        state: 'starting',
      });
      await assert.rejects(
        async () =>
          executeCaptainSelfHandover(
            { host, store },
            {
              captain: (await store.getCaptainById(cap.id))!,
              mode: 'user_rest',
              subject: { id: 'admin', role: 'admin' },
              input: { requestId: randomUUID() },
            },
          ),
        (err: unknown) => err instanceof PierError && err.code === 'delivery_unknown',
      );
      // Clean up Gen 6 by recording definite failure on its operation -> next request auto-advances to Gen 7!
      const gen6OpId = deriveCaptainGenerationCreateOperationId(cap.id, 6, inFlightReqId);
      operations.set(gen6OpId, {
        requestId: gen6OpId,
        sessionId: '',
        kind: 'message',
        state: 'failed',
        error: { code: 'invalid_request', message: 'definite failure', status: 400 },
      });
      const autoAdvanceRes = await executeCaptainSelfHandover(
        { host, store },
        {
          captain: (await store.getCaptainById(cap.id))!,
          mode: 'user_rest',
          subject: { id: 'admin', role: 'admin' },
          input: { requestId: randomUUID() },
        },
      );
      assert.ok(autoAdvanceRes);
      assert.equal(autoAdvanceRes.toGeneration, 7);
      assert.equal((await store.getGenerationByRequestId(inFlightReqId))?.state, 'failed');

      const gen7SessionId = autoAdvanceRes.toSessionId;
      sessionDetails.set(gen7SessionId, makeDetail(gen7SessionId, 'idle'));

      // =========================================================================
      // 3. P1-2: Atomic commitHandoverGeneration CAS protection & partial-crash recovery.
      // =========================================================================
      const staleReqId = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 8,
        createRequestId: staleReqId,
        state: 'starting',
      });
      // Stale CAS (expectedFromGeneration = 5 while captain is at Gen 7) MUST return conflict
      // and leave captain & generations untouched.
      const staleCommit = await store.commitHandoverGeneration({
        captainId: cap.id,
        expectedFromGeneration: 5,
        targetGeneration: 8,
        newSessionId: 'codex.hardening.stale-gen8',
        channel: {
          agent: 'codex',
          provider: 'primary-proxy',
          model: 'gpt-primary',
          effort: null,
          permissionMode: null,
          cwd: stateDir,
        },
        initialTurn: {
          id: randomUUID(),
          sourceTurnId: 'turn-stale-8',
          inputRequestId: staleReqId,
          inputRef: 'stale',
        },
      });
      assert.equal(staleCommit.status, 'conflict');
      assert.equal(staleCommit.reason, 'generation_mismatch');
      assert.equal(staleCommit.currentGeneration, 7);
      assert.equal((await store.getCaptainById(cap.id))?.generation, 7);
      assert.equal((await store.getCaptainById(cap.id))?.sessionId, gen7SessionId);
      assert.equal((await store.getGenerationByRequestId(staleReqId))?.state, 'starting');

      // Simulate legacy partial-commit crash: Gen 8 was marked 'active' with sessionId,
      // but captains.generation is STILL 7 and Gen 7 is STILL active!
      await store.updateGeneration(cap.id, 8, {
        state: 'active',
        sessionId: 'codex.hardening.partial-gen8',
      });
      const createdBeforePartialReplay = createdCalls.length;
      const partialReplay = await executeCaptainSelfHandover(
        { host, store },
        {
          captain: (await store.getCaptainById(cap.id))!,
          mode: 'user_rest',
          subject: { id: 'admin', role: 'admin' },
          input: { requestId: staleReqId },
        },
      );
      assert.ok(partialReplay);
      assert.equal(
        createdCalls.length,
        createdBeforePartialReplay,
        'Partial-crash recovery must reuse existing session without duplicate createSession',
      );
      assert.equal(partialReplay.replayed, false);
      assert.equal(partialReplay.toSessionId, 'codex.hardening.partial-gen8');
      assert.equal(partialReplay.toGeneration, 8);
      // Verify atomic completion: captain pointer advanced, Gen 7 retired, Gen 8 active, turn recorded.
      const capAtGen8 = (await store.getCaptainById(cap.id))!;
      assert.equal(capAtGen8.generation, 8);
      assert.equal(capAtGen8.sessionId, 'codex.hardening.partial-gen8');
      const gensAt8 = await store.listGenerations(cap.id);
      assert.equal(gensAt8.find((g) => g.generation === 7)?.state, 'retired');
      assert.equal(gensAt8.find((g) => g.generation === 8)?.state, 'active');
      assert.ok(await store.getTurnByRequestId(staleReqId));

      const gen8SessionId = capAtGen8.sessionId!;
      sessionDetails.set(gen8SessionId, makeDetail(gen8SessionId, 'idle'));

      // =========================================================================
      // 4. P1-4: Succession adapter shares quiet-window guard in BOTH
      //    listCandidates() and execute().
      // =========================================================================
      // 4a. Dispatching route -> blocked in listCandidates & execute(escape).
      const routeRec = await store.createRoute({
        id: 'route-dispatching-p14',
        captainId: cap.id,
        generation: 8,
        sourceTurnId: 'turn-8',
        itemKey: 'k-p14',
        action: 'dispatch_existing',
        state: 'dispatching',
        intentRef: 'inflight',
      });
      let candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates.length, 1);
      assert.equal(candidates[0]!.isCutoverBlocked, true);
      assert.ok(candidates[0]!.openWorkCount >= 1);
      assert.match(candidates[0]!.blockedReason ?? '', /routes_dispatching/);

      const createdBeforeP14 = createdCalls.length;
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );
      assert.equal(createdCalls.length, createdBeforeP14);

      // Clear dispatching route
      await store.updateRoute(routeRec.route.id, {
        expectedVersion: routeRec.route.version,
        state: 'delivered',
      });

      // 4b. waiting-approval -> blocked in listCandidates & execute(escape)
      sessionDetails.set(gen8SessionId, makeDetail(gen8SessionId, 'waiting-approval'));
      candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates[0]!.isCutoverBlocked, true);
      assert.ok(candidates[0]!.openWorkCount >= 1);
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );

      // 4c. waiting-input -> blocked in listCandidates & execute(escape)
      sessionDetails.set(gen8SessionId, makeDetail(gen8SessionId, 'waiting-input'));
      candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates[0]!.isCutoverBlocked, true);
      assert.ok(candidates[0]!.openWorkCount >= 1);
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );

      // 4d. Unreadable session status -> fail-closed in listCandidates & execute(escape)
      sessionDetails.set(gen8SessionId, new Error('transport timeout'));
      candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates[0]!.isCutoverBlocked, true);
      assert.match(candidates[0]!.blockedReason ?? '', /session_status_unavailable/);
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );

      // 4e. Normal running without quota exhaustion or failure -> still blocked even for escape!
      sessionDetails.set(gen8SessionId, makeDetail(gen8SessionId, 'running'));
      candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates[0]!.isCutoverBlocked, true);
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );

      // 4f. P1-R4: Shared channel quota exhaustion MUST NOT exempt a healthy running Captain!
      quotaExhaustions.push({
        agent: 'codex',
        providerId: 'primary-proxy',
        observedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        code: 'quota_exhausted',
      });
      sessionDetails.set(
        gen8SessionId,
        makeDetail(gen8SessionId, 'running', {
          turns: [
            { id: 'turn-healthy-run', status: 'running', startedAt: new Date().toISOString() },
          ],
          lastFailure: {
            kind: 'quota_exhausted',
            agent: 'codex',
            providerId: 'primary-proxy',
            code: 'quota_exhausted',
            detail: 'stale earlier failure from previous turn',
            retryable: false,
            observedAt: new Date().toISOString(),
          },
        }),
      );
      candidates = await registry.listSuccessionCandidates();
      assert.equal(
        candidates[0]!.isCutoverBlocked,
        true,
        'P1-R4: shared channel exhaustion must NOT exempt healthy running Captain',
      );
      assert.match(candidates[0]!.blockedReason ?? '', /session_running/);
      await assert.rejects(
        () =>
          registry.executeSessionSuccession({
            fromSessionId: gen8SessionId,
            reason: 'escape',
            requestId: randomUUID(),
          }),
        (err: unknown) => err instanceof PierError && err.code === 'captain_quiet_window_blocked',
      );

      // 4g. P1-R4: Only Captain's OWN explicit failure (latest turn failed or activityState=failed)
      // exempts running during escape recovery (when no dispatching/approval/input).
      sessionDetails.set(
        gen8SessionId,
        makeDetail(gen8SessionId, 'running', {
          turns: [
            { id: 'turn-prev', status: 'running', startedAt: new Date().toISOString() },
            { id: 'turn-latest', status: 'failed', startedAt: new Date().toISOString() },
          ],
        }),
      );
      candidates = await registry.listSuccessionCandidates();
      assert.equal(candidates[0]!.isCutoverBlocked, false);
      const escapeRes = await registry.executeSessionSuccession({
        fromSessionId: gen8SessionId,
        reason: 'escape',
        requestId: randomUUID(),
      });
      assert.ok(escapeRes.toSessionId);
      assert.notEqual(escapeRes.toSessionId, gen8SessionId);

      // =========================================================================
      // 4h. P1-R2: Captain succession adapter inspect() resolves derived
      //     createOperationId read-only: needs_resume / in_flight / failed / completed.
      // =========================================================================
      const capAtGen9 = (await store.getCaptainById(cap.id))!;
      const gen9SessionId = capAtGen9.sessionId!;
      sessionDetails.set(gen9SessionId, makeDetail(gen9SessionId, 'idle'));

      // Simulate crash after Gen 10 starting allocation + derived createSession completed,
      // BEFORE commitHandoverGeneration.
      const crashReqId = randomUUID();
      const alloc10 = await store.allocateNextGeneration({
        captainId: cap.id,
        createRequestId: crashReqId,
      });
      assert.equal(alloc10.status, 'allocated');
      const derivedGen10OpId = deriveCaptainGenerationCreateOperationId(
        cap.id,
        alloc10.generation.generation,
        crashReqId,
      );

      // Case 1: derived op still submitted -> in_flight (must NOT mutate DB)
      operations.set(derivedGen10OpId, {
        requestId: derivedGen10OpId,
        sessionId: '',
        kind: 'message',
        state: 'submitted',
      });
      const inspectInFlight = await registry.inspectSessionSuccession({
        requestId: crashReqId,
        fromSessionId: gen9SessionId,
        groupId: cap.id,
      });
      assert.equal(inspectInFlight.status, 'in_flight');
      assert.equal((await store.getCaptainById(cap.id))?.generation, 9);

      // Case 2: derived op completed -> needs_resume with created toSessionId (read-only!)
      const gen10CreatedSid = 'codex.hardening.gen10-derived';
      operations.set(derivedGen10OpId, {
        requestId: derivedGen10OpId,
        sessionId: gen10CreatedSid,
        kind: 'message',
        state: 'completed',
        receipt: { nativeId: gen10CreatedSid, sessionId: gen10CreatedSid, turnId: 'turn-10' },
      });
      // Outer crashReqId is NOT in operations at all!
      assert.equal(operations.get(crashReqId), undefined);
      const inspectNeedsResume = await registry.inspectSessionSuccession({
        requestId: crashReqId,
        fromSessionId: gen9SessionId,
        groupId: cap.id,
      });
      assert.deepEqual(inspectNeedsResume, {
        status: 'needs_resume',
        toSessionId: gen10CreatedSid,
        groupId: cap.id,
      });
      // Strictly read-only: captain generation MUST still be 9 before execute!
      assert.equal((await store.getCaptainById(cap.id))?.generation, 9);

      // Resume with same outer requestId -> reuses gen10CreatedSid with 0 duplicate createSession
      const createdBeforeGen10Resume = createdCalls.length;
      const resumedGen10 = await registry.executeSessionSuccession({
        fromSessionId: gen9SessionId,
        groupId: cap.id,
        reason: 'escape',
        requestId: crashReqId,
      });
      assert.equal(createdCalls.length, createdBeforeGen10Resume);
      assert.equal(resumedGen10.toSessionId, gen10CreatedSid);
      assert.equal((await store.getCaptainById(cap.id))?.generation, 10);

      // Case 3: After commit -> inspect returns completed!
      const inspectCompleted = await registry.inspectSessionSuccession({
        requestId: crashReqId,
        fromSessionId: gen9SessionId,
        groupId: cap.id,
      });
      assert.deepEqual(inspectCompleted, {
        status: 'completed',
        toSessionId: gen10CreatedSid,
        groupId: cap.id,
      });

      // Case 4: Unknown requestId on owned captain -> not_found
      const inspectUnknown = await registry.inspectSessionSuccession({
        requestId: randomUUID(),
        fromSessionId: gen10CreatedSid,
        groupId: cap.id,
      });
      assert.deepEqual(inspectUnknown, { status: 'not_found' });

      // =========================================================================
      // 5. P1-7: handover_lead(createReplacement) binds replacement creation to
      //    outer requestId and reuses confirmed replacement without duplicate POST.
      // =========================================================================
      const matterId = 'matter-p17';
      const leadId = 'codex.hardening.lead-1';
      const opsMap = new Map<string, PluginOperationRecord>();
      const postSessionPayloads: Array<Record<string, unknown>> = [];
      let handoverAttempt = 0;

      const opsCtx = {
        service: {
          store,
          host: {
            workspace: () => ({
              id: 'ws-hardening',
              role: 'hub' as const,
              sessionGroupingPluginId: 'matters',
            }),
            readOperation: async (reqId: string) => opsMap.get(reqId),
            readCreatedSessionId: () => undefined,
          },
        },
        caller: {
          captain: (await store.getCaptainById(cap.id))!,
          subject: { id: 'admin', role: 'admin' as const },
        },
        acl: buildOpsAclContext(false, new Map()),
      } as unknown as HandoverOpsCtx;

      const opsDeps: HandoverOpsDeps = {
        assertScopeAllows() {},
        async assertMatterAccessible() {
          return {
            matterTitle: 'P1-7 幂等测试事项',
            ancestorIds: [],
            matterCtx: {
              matter: { id: matterId, title: 'P1-7 幂等测试事项', status: 'active' },
              ancestors: [],
              members: [{ matterId, sessionId: leadId, role: 'coordinator', workState: 'active' }],
              delegations: [],
              memory: { own: [] },
            },
          };
        },
        async assertHttpSession() {},
        async readSessionDetail(_ctx, sid) {
          return makeDetail(sid, 'idle');
        },
        async requestAuto<T>(
          _ctx: HandoverOpsCtx,
          method: 'GET' | 'POST',
          url: string,
          payload?: object,
        ) {
          if (method === 'GET' && url === '/api/workspace/devices') {
            return {
              devices: [
                { id: 'dev-local', role: 'center', local: true, creationAgents: ['codex'] },
              ],
            } as T;
          }
          if (method === 'POST' && url === '/api/workspace/sessions') {
            const body = (payload ?? {}) as Record<string, unknown>;
            postSessionPayloads.push(body);
            const createReqId = String(body.requestId);
            const sid = `codex.hardening.replacement-${postSessionPayloads.length}`;
            const receipt: Receipt = { nativeId: sid, sessionId: sid, turnId: 'turn-rep-1' };
            opsMap.set(createReqId, {
              requestId: createReqId,
              sessionId: sid,
              kind: 'message',
              state: 'completed',
              receipt,
            });
            return receipt as T;
          }
          if (method === 'POST' && url === `/api/matters/${matterId}/handover`) {
            handoverAttempt += 1;
            if (handoverAttempt === 1) {
              throw new PierError(
                'upstream_timeout',
                'simulated handover timeout after session creation',
                504,
              );
            }
            const body = (payload ?? {}) as { toSessionId: string };
            return {
              matterId,
              toSessionId: body.toSessionId,
              demotedCoordinatorIds: [leadId],
              transferredDelegations: [],
              reboundDirectoryIds: [],
              alreadySoleCoordinator: false,
              notifications: [],
            } as T;
          }
          throw new Error(`unexpected requestAuto ${method} ${url}`);
        },
        async recordOpsAudit() {
          return 'audit-p17';
        },
      };

      const handoverReqId = randomUUID();
      const expectedCreateReqId = deterministicHandoverUuid(
        `captain-handover-lead-create:${handoverReqId}:${matterId}`,
      );

      // Attempt 1: replacement session created, then Matters handover times out (504).
      await assert.rejects(
        () =>
          runHandoverLead(
            opsCtx,
            {
              action: 'handover_lead',
              matterId,
              authorizationBasis: '验证替代主控创建幂等',
              createReplacement: { agent: 'codex', cwd: stateDir },
              requestId: handoverReqId,
            },
            opsDeps,
          ),
        (err: unknown) => err instanceof PierError && err.code === 'upstream_timeout',
      );
      assert.equal(postSessionPayloads.length, 1);
      assert.equal(postSessionPayloads[0]!.requestId, expectedCreateReqId);

      // Attempt 2: replay with same requestId MUST reuse replacement session and NEVER call POST /api/workspace/sessions again!
      const replayOutcome = await runHandoverLead(
        opsCtx,
        {
          action: 'handover_lead',
          matterId,
          authorizationBasis: '验证替代主控创建幂等',
          createReplacement: { agent: 'codex', cwd: stateDir },
          requestId: handoverReqId,
        },
        opsDeps,
      );
      assert.equal(
        postSessionPayloads.length,
        1,
        'P1-7: replay MUST NOT create a duplicate replacement session',
      );
      assert.equal(replayOutcome.toSessionId, 'codex.hardening.replacement-1');
      assert.equal(replayOutcome.requestId, handoverReqId);

      // Attempt 3: unknown in-flight createRequestId MUST reject with delivery_unknown without re-creating!
      const unknownHandoverReqId = randomUUID();
      const unknownCreateReqId = deterministicHandoverUuid(
        `captain-handover-lead-create:${unknownHandoverReqId}:${matterId}`,
      );
      opsMap.set(unknownCreateReqId, {
        requestId: unknownCreateReqId,
        sessionId: '',
        kind: 'message',
        state: 'unknown',
      });
      await assert.rejects(
        () =>
          runHandoverLead(
            opsCtx,
            {
              action: 'handover_lead',
              matterId,
              authorizationBasis: '验证未决替代创建拒绝重创',
              createReplacement: { agent: 'codex', cwd: stateDir },
              requestId: unknownHandoverReqId,
            },
            opsDeps,
          ),
        (err: unknown) => err instanceof PierError && err.code === 'delivery_unknown',
      );
      assert.equal(postSessionPayloads.length, 1);
    } finally {
      await store.close();
      await env.cleanup();
    }
  });
}

await runHardeningSymmetrySuite('SQLite', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-captain-hardening-sqlite-'));
  const store = new SqliteCaptainStore(stateDir);
  return {
    stateDir,
    store,
    async cleanup() {
      await rm(stateDir, { recursive: true, force: true });
    },
  };
});

await runHardeningSymmetrySuite('PGlite / PostgreSQL', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-captain-hardening-pg-'));
  const pglite = new PGlite();
  await pglite.waitReady;
  const dbCtx = createPgliteDbContext(pglite);
  const store = new PostgresCaptainStore(dbCtx);
  await store.init();
  return {
    stateDir,
    store,
    async cleanup() {
      await pglite.close();
      await rm(stateDir, { recursive: true, force: true });
    },
  };
});
