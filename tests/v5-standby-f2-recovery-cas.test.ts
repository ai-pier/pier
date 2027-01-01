import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type {
  QuotaOverviewItem,
  SessionGroup,
  SessionGroupHostService,
} from '../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginOperationRecord,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import { createSessionSuccessionRegistry } from '../apps/daemon/src/session-target-redirect.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainStore,
} from '../plugins/captain/src/index.ts';
import { registerCaptainSuccessionAdapter } from '../plugins/captain/src/succession-adapter.ts';
import {
  PostgresStandbyStore,
  SqliteStandbyStore,
  StandbyEngine,
  type StandbyDuty,
  type StandbyScheduler,
  type StandbyStoreLike,
} from '../plugins/standby/src/index.ts';
import { evaluateWorkerStandbyRecovery } from '../plugins/standby/src/engine-recipe.ts';
import { createStandbyEngineContext } from '../plugins/standby/src/engine-context.ts';

function createPgliteDbContext(pglite: PGlite, schema: string): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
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
    query: exec.query,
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

function createInMemorySessionGroups(): SessionGroupHostService {
  const groups = new Map<string, SessionGroup>();
  const bySession = new Map<string, string>();
  let revSeq = 0;

  return {
    async getByGroupId(groupId) {
      return groups.get(groupId);
    },
    async getBySessionId(sessionId) {
      const gid = bySession.get(sessionId);
      return gid ? groups.get(gid) : undefined;
    },
    async list() {
      return [...groups.values()];
    },
    async createOrJoin(input) {
      const groupId = input.groupId ?? `grp-${randomUUID().slice(0, 8)}`;
      const existing = groups.get(groupId);
      const members = [
        ...new Set([...(existing?.memberSessionIds ?? []), ...input.memberSessionIds]),
      ];
      const activeSessionId = input.activateSessionId ?? input.activeSessionId;
      const now = new Date().toISOString();
      const next: SessionGroup = {
        groupId,
        activeSessionId,
        memberSessionIds: members,
        members: members.map((sid, idx) => ({ sessionId: sid, joinedAt: now, orderIndex: idx })),
        handoffHistory: existing?.handoffHistory ?? [],
        revision: (existing?.revision ?? 0) + 1 + (revSeq++ ? 0 : 0),
        createdAt: existing?.createdAt ?? now,
        updatedAt: now,
      };
      groups.set(groupId, next);
      for (const sid of members) bySession.set(sid, groupId);
      return next;
    },
    async switchActive(groupId, toSessionId) {
      const existing = groups.get(groupId);
      if (!existing) throw new Error('group_not_found');
      const next: SessionGroup = {
        ...existing,
        activeSessionId: toSessionId,
        revision: existing.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      groups.set(groupId, next);
      return next;
    },
    async detachMember(groupId, sessionId) {
      const existing = groups.get(groupId);
      if (!existing) throw new Error('group_not_found');
      bySession.delete(sessionId);
      const remaining = existing.memberSessionIds.filter((s) => s !== sessionId);
      if (remaining.length < 2) {
        for (const s of remaining) bySession.delete(s);
        groups.delete(groupId);
        return { dissolved: true, removedSessionId: sessionId, promotedSessionId: remaining[0] };
      }
      const next: SessionGroup = {
        ...existing,
        memberSessionIds: remaining,
        activeSessionId:
          existing.activeSessionId === sessionId ? remaining[0]! : existing.activeSessionId,
        revision: existing.revision + 1,
        updatedAt: new Date().toISOString(),
      };
      groups.set(groupId, next);
      return { dissolved: false, group: next, removedSessionId: sessionId };
    },
  };
}

function makeQuotaOverview(
  providerId: string,
  remainingPercent: number,
  nowIso: string,
): QuotaOverviewItem[] {
  const target = {
    deviceId: 'local',
    sourceBindingId: providerId,
    owner: { kind: 'provider' as const, providerId },
    quotaScopeId: providerId,
    accountGeneration: '1',
  };
  return [
    {
      deviceId: 'local',
      status: 'ready',
      views: [
        {
          target,
          capabilities: { active: 'supported', passive: false },
          freshness: 'fresh',
          connectivity: 'online',
          fetchedAt: nowIso,
          current: {
            kind: 'available',
            snapshot: {
              version: 1,
              target,
              label: providerId,
              observedAt: nowIso,
              completeness: 'complete',
              windows: [
                {
                  id: 'w1',
                  label: '5h',
                  metric: {
                    kind: 'percent',
                    usedPercent: 100 - remainingPercent,
                    remainingPercent,
                  },
                  modelMatch: { kind: 'all' },
                  source: 'active',
                  observedAt: nowIso,
                  windowSeconds: 3600,
                },
              ],
            },
          },
        },
      ],
    },
  ];
}

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] Track F2 P1-3: Captain pre-delivery crash needs_resume + groupId reconnect + >200 switching pagination + in_flight timer convergence`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-f2-p13-${driver}-`));
    let pglite: PGlite | undefined;
    let standbyStore: StandbyStoreLike;
    let captainStore: CaptainStore;

    if (driver === 'sqlite') {
      standbyStore = new SqliteStandbyStore(stateDir);
      captainStore = new SqliteCaptainStore(stateDir);
    } else {
      pglite = new PGlite();
      await pglite.waitReady;
      const db = createPgliteDbContext(pglite, 'public');
      const pgStandby = new PostgresStandbyStore(db);
      await pgStandby.init();
      standbyStore = pgStandby;
      const pgCaptain = new PostgresCaptainStore(db);
      await pgCaptain.init();
      captainStore = pgCaptain;
    }

    t.after(async () => {
      await standbyStore.close();
      await captainStore.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    const operations = new Map<string, PluginOperationRecord>();
    const sessionGroups = createInMemorySessionGroups();
    const registry = createSessionSuccessionRegistry(() => undefined);
    let createdSeq = 0;
    const createdOpIds: string[] = [];

    const scheduledTimers: Array<{ fn: () => void; delayMs: number }> = [];
    const scheduler: StandbyScheduler = {
      setTimeout(fn, delayMs) {
        const entry = { fn, delayMs };
        scheduledTimers.push(entry);
        return entry;
      },
      clearTimeout(handle) {
        const idx = scheduledTimers.indexOf(handle as { fn: () => void; delayMs: number });
        if (idx >= 0) scheduledTimers.splice(idx, 1);
      },
    };

    let nowMs = Date.parse('2027-01-02T05:00:00.000Z');
    const host = {
      stateDir,
      options: Object.freeze({}),
      workspace: () => ({ id: 'ws-p13', role: 'hub' as const }),
      listProviders: () => [],
      listRuntimeSources: () => [],
      listRuntimeRoots: () => [],
      listQuotaExhaustions: () => [],
      emitPluginEvent: () => undefined,
      notifyWorkspaceChange: () => undefined,
      log: () => undefined,
      sessionGroups,
      registerSessionTargetResolver: (
        resolver: Parameters<NonNullable<PierPluginServerHost['registerSessionTargetResolver']>>[0],
      ) => {
        registry.targetResolvers.push({ pluginId: 'captain', item: resolver });
      },
      resolveSessionTarget: (sid: string) => registry.resolveSessionTarget(sid),
      registerSessionSuccessionAdapter: (
        adapter: Parameters<
          NonNullable<PierPluginServerHost['registerSessionSuccessionAdapter']>
        >[0],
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
      readOperation: async (reqId: string) => operations.get(reqId),
      readSession: async (sessionId: string) => ({
        session: {
          id: sessionId,
          agent: 'codex',
          nativeId: sessionId,
          title: sessionId,
          cwd: stateDir,
          updatedAt: new Date(nowMs).toISOString(),
          activity: { state: 'idle' },
        },
        access: { mode: 'reply' as const },
        acceptsImages: false,
        messages: [],
        turns: [],
        approvals: [],
        pendingQuestions: [],
      }),
      creationCapabilities: () => ({ pierMcp: true }),
      createSession: async (input: { requestId: string }) => {
        createdOpIds.push(input.requestId);
        const sessionId = `cap-resumed-${++createdSeq}`;
        const receipt = { nativeId: sessionId, sessionId, turnId: `turn-${sessionId}` };
        operations.set(input.requestId, {
          requestId: input.requestId,
          sessionId,
          state: 'completed',
          receipt,
        });
        return receipt;
      },
    } as unknown as PierPluginServerHost;

    registerCaptainSuccessionAdapter(host, captainStore);

    // --- Part A: Captain registered `starting` Gen 2, crashed BEFORE calling createSession (no op!) ---
    const cap = await captainStore.createCaptain({
      workspaceId: 'ws-p13',
      ownerId: 'admin',
      id: 'cap-crash',
      name: 'Crash Recovery Captain',
      agent: 'codex',
      provider: 'native',
      cwd: stateDir,
      sessionId: 'cap-gen1-sid',
      generation: 1,
    });
    await captainStore.createGeneration({
      captainId: cap.id,
      generation: 1,
      createRequestId: randomUUID(),
      sessionId: 'cap-gen1-sid',
      state: 'active',
      seededAt: new Date(nowMs).toISOString(),
    });

    const preDeliveryCrashReqId = randomUUID();
    const alloc = await captainStore.allocateNextGeneration({
      captainId: cap.id,
      createRequestId: preDeliveryCrashReqId,
      channelOverride: {
        agent: 'codex',
        provider: 'backup-cap',
        model: 'gpt-backup',
        effort: null,
        permissionMode: null,
        cwd: stateDir,
      },
    });
    assert.equal(alloc.status, 'allocated');

    // Verify inspect distinguishes pre-delivery crash (`needs_resume`) from `in_flight`!
    const inspected = await registry.inspectSessionSuccession({
      requestId: preDeliveryCrashReqId,
      fromSessionId: 'cap-gen1-sid',
      groupId: cap.id,
    });
    assert.deepEqual(inspected, { status: 'needs_resume', groupId: cap.id });

    // Seed Standby `switching` duty WITHOUT groupId (simulating crash before commit).
    const capDutyId = '0000-cap-crash-duty';
    await standbyStore.createDuty({
      id: capDutyId,
      matterId: cap.id,
      targetKind: 'captain',
      originSessionId: 'cap-gen1-sid',
      standbySessionId: '',
      originChannelKey: 'codex:native',
      originLabel: 'Codex',
      standbyChannelKey: 'codex:backup-cap',
      standbyLabel: 'Backup Cap',
      originAgent: 'codex',
      originProvider: 'native',
      standbyAgent: 'codex',
      standbyProvider: 'backup-cap',
      standbyModel: 'gpt-backup',
      status: 'switching',
      switchedAt: new Date(nowMs).toISOString(),
      pendingRequestId: preDeliveryCrashReqId,
      pendingAction: 'switch',
      pendingFromSessionId: 'cap-gen1-sid',
      pendingTargetChannelKey: 'codex:backup-cap',
      pendingTargetLabel: 'Backup Cap',
      pendingTargetAgent: 'codex',
      pendingTargetProvider: 'backup-cap',
      pendingTargetModel: 'gpt-backup',
      pendingReason: 'quota_exhausted',
      updatedAt: new Date(nowMs).toISOString(),
    });

    // --- Part B: Seed 235 standalone switching duties (> 200 page boundary!) ---
    const totalBulk = 235;
    for (let i = 0; i < totalBulk; i += 1) {
      const reqId = `bulk-req-${String(i).padStart(4, '0')}`;
      const originSid = `bulk-origin-${i}`;
      const targetSid = `bulk-target-${i}`;
      if (i % 2 === 0) {
        operations.set(reqId, {
          requestId: reqId,
          sessionId: targetSid,
          state: 'completed',
          receipt: { nativeId: targetSid, sessionId: targetSid, turnId: `t-${i}` },
        });
      }
      await standbyStore.createDuty({
        id: `bulk-duty-${String(i).padStart(4, '0')}`,
        targetKind: 'session',
        originSessionId: originSid,
        standbySessionId: '',
        originChannelKey: 'codex:native',
        originLabel: 'Codex',
        standbyChannelKey: 'codex:backup',
        standbyLabel: 'Backup',
        originAgent: 'codex',
        originProvider: 'native',
        standbyAgent: 'codex',
        standbyProvider: 'backup',
        status: 'switching',
        switchedAt: new Date(nowMs).toISOString(),
        pendingRequestId: reqId,
        pendingAction: 'switch',
        pendingFromSessionId: originSid,
        pendingTargetChannelKey: 'codex:backup',
        pendingTargetLabel: 'Backup',
        pendingTargetAgent: 'codex',
        pendingTargetProvider: 'backup',
        pendingReason: 'quota_exhausted',
        updatedAt: new Date(nowMs).toISOString(),
      });
    }

    // --- Part C: Seed 1 genuinely `in_flight` switching duty (`op.state === 'submitted'`) ---
    const inFlightReqId = 'inflight-req-0001';
    operations.set(inFlightReqId, {
      requestId: inFlightReqId,
      sessionId: '',
      state: 'submitted',
    });
    const inFlightDutyId = 'zzzz-inflight-duty';
    await standbyStore.createDuty({
      id: inFlightDutyId,
      targetKind: 'session',
      originSessionId: 'inflight-origin',
      standbySessionId: '',
      originChannelKey: 'codex:native',
      originLabel: 'Codex',
      standbyChannelKey: 'codex:backup',
      standbyLabel: 'Backup',
      originAgent: 'codex',
      originProvider: 'native',
      standbyAgent: 'codex',
      standbyProvider: 'backup',
      status: 'switching',
      switchedAt: new Date(nowMs).toISOString(),
      pendingRequestId: inFlightReqId,
      pendingAction: 'switch',
      pendingFromSessionId: 'inflight-origin',
      pendingTargetChannelKey: 'codex:backup',
      pendingTargetLabel: 'Backup',
      pendingTargetAgent: 'codex',
      pendingTargetProvider: 'backup',
      pendingReason: 'quota_exhausted',
      updatedAt: new Date(nowMs).toISOString(),
    });

    const engine = new StandbyEngine(standbyStore, host, { clock: () => nowMs, scheduler });
    const startRes = await engine.start();

    // 1 Captain + 118 completed bulk duties = 119 recovered; 117 failed bulk rolled back; 1 in_flight pending!
    assert.equal(startRes.recovered, 119);
    assert.equal(startRes.rolledBack, 117);
    assert.equal(startRes.pending, 1);

    // Verify Captain Gen 2 resumed seamlessly, committed, AND Standby duty got real groupId!
    const recoveredCapDuty = await standbyStore.getDuty(capDutyId);
    assert.equal(recoveredCapDuty?.status, 'on_duty');
    assert.equal(recoveredCapDuty?.standbySessionId, 'cap-resumed-1');
    assert.ok(recoveredCapDuty?.groupId, 'recovered duty must reconnect real logical groupId');
    const capGroup = await sessionGroups.getByGroupId(recoveredCapDuty!.groupId!);
    assert.equal(capGroup?.activeSessionId, 'cap-resumed-1');
    const updatedCap = await captainStore.getCaptainById(cap.id);
    assert.equal(updatedCap?.generation, 2);
    assert.equal(updatedCap?.sessionId, 'cap-resumed-1');
    assert.equal(createdOpIds.length, 1);

    // Verify bulk duty #234 (past the 200 cap!) was recovered with groupId reconnected!
    const lastBulkDuty = await standbyStore.getDuty('bulk-duty-0234');
    assert.equal(lastBulkDuty?.status, 'on_duty');
    assert.equal(lastBulkDuty?.standbySessionId, 'bulk-target-234');
    assert.ok(lastBulkDuty?.groupId);

    // Verify real `in_flight` duty scheduled a retry timer and converges once op completes!
    assert.equal(
      scheduledTimers.length,
      1,
      'must schedule retry timer for in_flight switching duty',
    );
    operations.set(inFlightReqId, {
      requestId: inFlightReqId,
      sessionId: 'inflight-target-final',
      state: 'completed',
      receipt: {
        nativeId: 'inflight-target-final',
        sessionId: 'inflight-target-final',
        turnId: 't-inflight',
      },
    });
    nowMs += 5_000;
    await engine.processDueRecoveries();

    const convergedInFlight = await standbyStore.getDuty(inFlightDutyId);
    assert.equal(convergedInFlight?.status, 'on_duty');
    assert.equal(convergedInFlight?.standbySessionId, 'inflight-target-final');
    assert.ok(convergedInFlight?.groupId);
    assert.deepEqual(await standbyStore.listSwitchingDuties({ limit: 10 }), []);
    engine.close();
  });

  test(`[${driver}] Track F2 P1-4: worker standby recovery CAS prevents stale resurrection and false events`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-f2-p14-${driver}-`));
    let pglite: PGlite | undefined;
    let store: StandbyStoreLike;

    if (driver === 'sqlite') {
      store = new SqliteStandbyStore(stateDir);
    } else {
      pglite = new PGlite();
      await pglite.waitReady;
      const pgStore = new PostgresStandbyStore(createPgliteDbContext(pglite, 'public'));
      await pgStore.init();
      store = pgStore;
    }

    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(stateDir, { recursive: true, force: true });
    });

    let nowMs = Date.parse('2027-01-02T06:00:00.000Z');
    const publishedTypes: string[] = [];
    let releaseQuotaRead: ((items: QuotaOverviewItem[]) => void) | undefined;
    let quotaStartedResolve: (() => void) | undefined;
    let quotaStarted = new Promise<void>((r) => {
      quotaStartedResolve = r;
    });

    const host = {
      stateDir,
      options: Object.freeze({}),
      listProviders: () => [],
      listRuntimeSources: () => [],
      listQuotaExhaustions: () => [],
      readQuotaOverview: () =>
        new Promise<QuotaOverviewItem[]>((resolve) => {
          releaseQuotaRead = resolve;
          quotaStartedResolve?.();
        }),
      emitPluginEvent: (ev: { type: string }) => {
        publishedTypes.push(ev.type);
      },
      notifyWorkspaceChange: () => undefined,
      log: () => undefined,
    } as unknown as PierPluginServerHost;

    const ctx = createStandbyEngineContext({
      store,
      host,
      now: () => nowMs,
      maxEvents: 100,
    });

    const policy = await store.updatePolicy(
      {
        enabled: true,
        hysteresisMinutes: 0,
        recoveryMinRemainPct: 20,
        returnMode: 'confirm',
      },
      new Date(nowMs).toISOString(),
    );

    // Case A: While recovery evaluation is awaiting quota overview, user manually clears worker standby -> stale eval MUST NOT resurrect!
    const duty1 = await store.setWorkerStandby(
      {
        id: 'worker-duty-1',
        revision: 1,
        status: 'on_duty',
        primaryRecipeId: 'plan-a',
        standbyRecipeId: 'plan-b',
        originChannelKey: 'codex:work-a',
        originAgent: 'codex',
        originProvider: 'work-a',
        standbyChannelKey: 'codex:work-b',
        standbyAgent: 'codex',
        standbyProvider: 'work-b',
        switchedAt: new Date(nowMs - 60_000).toISOString(),
        updatedAt: new Date(nowMs - 60_000).toISOString(),
      },
      new Date(nowMs - 60_000).toISOString(),
    );
    assert.ok(duty1);

    const staleEvalA = evaluateWorkerStandbyRecovery(ctx, duty1, policy);
    await quotaStarted;

    // Concurrent manual return clears worker standby via CAS.
    const manualClear = await store.compareAndSetWorkerStandby(
      null,
      new Date(nowMs).toISOString(),
      {
        dutyId: duty1.id,
        status: 'on_duty',
        revision: duty1.revision,
      },
    );
    assert.equal(manualClear.updated, true);
    assert.equal(await store.getWorkerStandby(), null);

    // Release delayed quota overview returning 80% remaining -> CAS MUST FAIL!
    releaseQuotaRead!(makeQuotaOverview('work-a', 80, new Date(nowMs).toISOString()));
    await staleEvalA;

    assert.equal(
      await store.getWorkerStandby(),
      null,
      'P1-4: stale recovery eval must NOT resurrect manually returned worker standby',
    );
    assert.equal(
      publishedTypes.filter((t) => t === 'standby.origin_recovered').length,
      0,
      'P1-4: stale recovery eval must NOT publish false origin_recovered event',
    );
    assert.equal(
      (await store.listEvents(50)).filter((e) => e.kind === 'origin_recovered').length,
      0,
    );

    // Case B: While evaluation is suspended on duty2, duty2 is replaced by duty3 -> stale duty2 eval MUST NOT overwrite duty3!
    quotaStarted = new Promise<void>((r) => {
      quotaStartedResolve = r;
    });
    const duty2 = await store.setWorkerStandby(
      {
        id: 'worker-duty-2',
        revision: 1,
        status: 'on_duty',
        primaryRecipeId: 'plan-a',
        standbyRecipeId: 'plan-b',
        originChannelKey: 'codex:work-a',
        originAgent: 'codex',
        originProvider: 'work-a',
        standbyChannelKey: 'codex:work-b',
        standbyAgent: 'codex',
        standbyProvider: 'work-b',
        switchedAt: new Date(nowMs - 60_000).toISOString(),
        updatedAt: new Date(nowMs - 60_000).toISOString(),
      },
      new Date(nowMs - 60_000).toISOString(),
    );
    assert.ok(duty2);

    const staleEvalB = evaluateWorkerStandbyRecovery(ctx, duty2, policy);
    await quotaStarted;

    // Replace with duty3 (different recipe/id).
    const duty3 = await store.setWorkerStandby(
      {
        id: 'worker-duty-3',
        revision: 1,
        status: 'on_duty',
        primaryRecipeId: 'plan-c',
        standbyRecipeId: 'plan-d',
        originChannelKey: 'claude:work-c',
        originAgent: 'claude',
        originProvider: 'work-c',
        standbyChannelKey: 'claude:work-d',
        standbyAgent: 'claude',
        standbyProvider: 'work-d',
        switchedAt: new Date(nowMs).toISOString(),
        updatedAt: new Date(nowMs).toISOString(),
      },
      new Date(nowMs).toISOString(),
    );
    assert.ok(duty3);

    releaseQuotaRead!(makeQuotaOverview('work-a', 95, new Date(nowMs).toISOString()));
    await staleEvalB;

    const afterB = await store.getWorkerStandby();
    assert.equal(afterB?.id, 'worker-duty-3');
    assert.equal(afterB?.status, 'on_duty');
    assert.equal(afterB?.primaryRecipeId, 'plan-c');
    assert.equal(publishedTypes.filter((t) => t === 'standby.origin_recovered').length, 0);
  });
}
