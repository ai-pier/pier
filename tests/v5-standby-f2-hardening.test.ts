import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type Message,
  type NativeSession,
  type ReplySettings,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { QuotaExhaustionStore } from '../apps/daemon/src/quota-exhaustion.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { PierHubStorage, SqlExecutor } from '../apps/daemon/src/storage/types.ts';
import {
  createCaptainPlugin,
  PostgresCaptainStore,
  SqliteCaptainStore,
  type CaptainStore,
} from '../plugins/captain/src/index.ts';
import { resolveTrustedMcpCaptain } from '../plugins/captain/src/identity.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import {
  createStandbyPlugin,
  PostgresStandbyStore,
  SqliteStandbyStore,
  StandbyClient,
} from '../plugins/standby/src/index.ts';

interface CreatedCall {
  agent: string;
  nativeId: string;
  provider?: string;
  model?: string;
}

interface SentCall {
  agent: string;
  nativeId: string;
  text: string;
}

function createHarnessRuntime(cwd: string) {
  const sessions = new Map<string, NativeSession>();
  const providerById = new Map<string, string>();
  const modelById = new Map<string, string>();
  const createdCalls: CreatedCall[] = [];
  const sentCalls: SentCall[] = [];
  let seq = 0;

  const seedSession = (
    agent: string,
    nativeId: string,
    title: string,
    opts?: { provider?: string; model?: string },
  ) => {
    const now = new Date().toISOString();
    if (opts?.provider) providerById.set(nativeId, opts.provider);
    if (opts?.model) modelById.set(nativeId, opts.model);
    sessions.set(`${agent}:${nativeId}`, {
      nativeId,
      title,
      cwd,
      ...(opts?.provider && { provider: opts.provider }),
      updatedAt: now,
      activity: { state: 'idle' },
    });
  };

  const makeAdapter = (
    agent: string,
    supportedWireApis: readonly ('openai-responses' | 'anthropic-messages')[],
  ): Adapter => {
    const lookup = async (nativeId: string) => {
      const found = sessions.get(`${agent}:${nativeId}`);
      if (!found) throw new PierError('session_not_found', `Missing ${agent}:${nativeId}`, 404);
      return found;
    };
    return {
      agent,
      supportsPierMcp: true,
      supportedWireApis,
      async list() {
        const out: NativeSession[] = [];
        for (const [k, v] of sessions.entries()) {
          if (k.startsWith(`${agent}:`)) out.push(v);
        }
        return out;
      },
      lookup,
      sessionProvider(nativeId) {
        return providerById.get(nativeId);
      },
      async read(nativeId) {
        const s = await lookup(nativeId);
        const provider = providerById.get(nativeId);
        const model = modelById.get(nativeId);
        const messages: Message[] = [
          { id: `u-${nativeId}`, role: 'user', text: '推进任务', at: s.updatedAt },
          { id: `a-${nativeId}`, role: 'assistant', text: '当前空闲', at: s.updatedAt },
        ];
        return {
          session: s,
          ...(provider && { provider }),
          ...((provider || model) && {
            replySelection: {
              ...(provider && { provider }),
              ...(model && { model }),
            },
          }),
          messages,
          turns: [{ id: `t-${nativeId}`, status: 'completed' }],
          access: { mode: 'reply' },
        };
      },
      async create(targetCwd: string, _text: string, _images, settings?: ReplySettings) {
        seq += 1;
        const nativeId = `${agent}-created-${seq}`;
        const provider = settings?.provider;
        const model = settings?.model;
        if (provider) providerById.set(nativeId, provider);
        if (model) modelById.set(nativeId, model);
        sessions.set(`${agent}:${nativeId}`, {
          nativeId,
          title: `${agent} Created ${seq}`,
          cwd: targetCwd,
          ...(provider && { provider }),
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' },
        });
        createdCalls.push({
          agent,
          nativeId,
          ...(provider && { provider }),
          ...(model && { model }),
        });
        return { nativeId, turnId: `t-create-${seq}` };
      },
      async send(nativeId: string, text: string) {
        await lookup(nativeId);
        sentCalls.push({ agent, nativeId, text });
        return { nativeId, turnId: `t-send-${randomUUID().slice(0, 8)}` };
      },
      async createModels() {
        return {
          controls: { model: true, effort: true },
          models: [
            {
              id: 'ext-lead-m',
              name: 'Ext Lead',
              isDefault: true,
              acceptsImages: true,
              efforts: [],
            },
            {
              id: 'ext-work-m',
              name: 'Ext Work',
              isDefault: false,
              acceptsImages: true,
              efforts: [],
            },
            {
              id: 'ext-work-backup',
              name: 'Ext Backup',
              isDefault: false,
              acceptsImages: true,
              efforts: [],
            },
            { id: 'corp-m', name: 'Corp Work', isDefault: false, acceptsImages: true, efforts: [] },
          ],
        };
      },
    };
  };

  return { sessions, createdCalls, sentCalls, seedSession, makeAdapter };
}

async function openBackend(
  driver: 'sqlite' | 'postgres',
  stateDir: string,
  schema: string,
): Promise<{
  pglite?: PGlite;
  openHubStorage: () => Promise<PierHubStorage>;
  closeAll: () => Promise<void>;
}> {
  if (driver === 'sqlite') {
    return {
      async openHubStorage() {
        const storage = createSqliteHubStorage({ stateDir });
        await storage.init();
        return storage;
      },
      async closeAll() {},
    };
  }
  const pglite = new PGlite();
  await pglite.waitReady;
  const executor: SqlExecutor = {
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await pglite.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    pglite,
    async openHubStorage() {
      const storage = createPostgresHubStorage({ stateDir, schema, executor });
      await storage.init();
      return storage;
    },
    async closeAll() {
      await pglite.close();
    },
  };
}

async function until(fn: () => Promise<boolean>, label: string, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`Timed out waiting for: ${label}`);
}

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] Track F2 P0-3 + P1-2 + P1-5: worker override safety, Captain no-bypass return, and redirect cleanup`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-f2-hardening-${driver}-`));
    const schema = `pier_f2_${driver}`;
    let nowMs = Date.parse('2027-01-02T04:00:00.000Z');
    const rt = createHarnessRuntime(stateDir);
    rt.seedSession('codex', 'lead-ext', 'External Lead', {
      provider: 'ext-work-a',
      model: 'ext-lead-m',
    });
    rt.seedSession('codex', 'solo-a', 'Standalone A', {
      provider: 'ext-work-a',
      model: 'ext-m',
    });
    rt.seedSession('codex', 'solo-b', 'Standalone B', {
      provider: 'ext-work-b',
      model: 'ext-m-b',
    });

    const backend = await openBackend(driver, stateDir, schema);

    const bootDaemon = async (opts: { includeStandby: boolean }) => {
      const storage = await backend.openHubStorage();
      const quota = new QuotaExhaustionStore(stateDir);
      const service = new PierService(
        [
          { adapter: rt.makeAdapter('codex', ['openai-responses']), source: 'codex.f2test' },
          { adapter: rt.makeAdapter('claude', ['anthropic-messages']), source: 'claude.f2test' },
        ],
        () => true,
      );
      const plugins: PierPlugin[] = [createMattersPlugin(), createCaptainPlugin()];
      if (opts.includeStandby) {
        plugins.push(createStandbyPlugin({ clock: () => nowMs }));
      }
      const app = buildServer({
        service,
        journal: storage.journal,
        events: storage.events,
        storage,
        plugins,
        quotaExhaustions: quota,
      });
      await app.listen({ host: '127.0.0.1', port: 0 });
      const addr = app.server.address();
      assert.ok(addr && typeof addr !== 'string');
      const baseUrl = `http://127.0.0.1:${addr.port}`;
      const token = storage.journal.token;
      const client = new PierClient({ baseUrl, token });
      const matters = new MattersClient(client);
      const standby = new StandbyClient(client);
      const close = async () => {
        await app.close();
        await storage.close();
      };
      return { app, storage, quota, client, matters, standby, baseUrl, token, close };
    };

    let hub = await bootDaemon({ includeStandby: true });
    t.after(async () => {
      await hub.close().catch(() => undefined);
      await backend.closeAll();
      await rm(stateDir, { recursive: true, force: true });
    });

    const putProvider = async (
      id: string,
      trustDomain: 'internal' | 'external',
      wireApi: 'openai-responses' | 'anthropic-messages' = 'openai-responses',
      models: string[] = [
        'ext-lead-m',
        'ext-work-m',
        'ext-work-backup',
        'corp-m',
        'cap-m1',
        'cap-m2',
      ],
    ) => {
      await hub.client.requestJson(`/api/providers/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: id,
          wireApi,
          baseUrl: 'https://example.invalid/v1',
          trustDomain,
          models,
          defaultModel: models[0],
        }),
      });
    };

    await putProvider('ext-work-a', 'external');
    await putProvider('ext-work-b', 'external');
    await putProvider('ext-work-c', 'external');
    await putProvider('corp-internal-work', 'internal');
    await putProvider('cap-primary', 'internal');
    await putProvider('cap-backup', 'internal');

    const listed = (await hub.client.list()).sessions;
    const findId = (nativeId: string) => {
      const found = listed.find((s) => s.nativeId === nativeId);
      assert.ok(found, `missing ${nativeId}`);
      return found.id;
    };
    const leadExtId = findId('lead-ext');
    const soloA = findId('solo-a');
    const soloB = findId('solo-b');

    // =========================================================================
    // 1. P0-3: Worker Dispatch Override validates currentProfile, recipeId & trustDomain
    // =========================================================================
    const matterA = await hub.matters.createMatter({ title: 'P0-3 Worker Safety' });
    await hub.matters.assignSessionMatter(matterA.id, {
      sessionId: leadExtId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // Save and apply custom recipes via Matters dispatch-presets API so `presetLibrary.lastAppliedId` is real.
    const listPresets = () =>
      hub.client.requestJson<{
        version: string;
        presets: Array<{ id: string; name: string; token: string }>;
      }>('/api/matters/dispatch-presets');
    const saveCustomRecipe = async (
      name: string,
      profiles: Record<string, { agent: string; provider: string; model: string }>,
    ) => {
      const current = await listPresets();
      const saved = await hub.client.requestJson<{ id: string }>(
        '/api/matters/dispatch-presets/custom',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ action: 'save', version: current.version, name, profiles }),
        },
      );
      return saved.id;
    };
    const applyCustomRecipe = async (id: string) => {
      const current = await listPresets();
      const found = current.presets.find((p) => p.id === id);
      assert.ok(found, `preset ${id} missing from list`);
      await hub.client.requestJson('/api/matters/dispatch-presets/apply', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ id, token: found.token, confirm: true }),
      });
    };

    const recipeAId = await saveCustomRecipe('Plan A', {
      coordinator: { agent: 'codex', provider: 'ext-work-a', model: 'ext-lead-m' },
      work: { agent: 'codex', provider: 'ext-work-a', model: 'ext-work-m' },
    });
    const recipeCId = await saveCustomRecipe('Plan C', {
      coordinator: { agent: 'codex', provider: 'ext-work-c', model: 'ext-lead-m' },
      work: { agent: 'codex', provider: 'ext-work-c', model: 'ext-work-m' },
    });
    await applyCustomRecipe(recipeAId);

    const pol0 = (await hub.standby.getPolicy()).policy;
    await hub.standby.updatePolicy({
      expectedRevision: pol0.revision,
      enabled: true,
      strictTrustDomain: true,
      hysteresisMinutes: 30,
      recoveryMinRemainPct: 20,
      linkedRecipe: {
        primaryRecipeId: recipeAId,
        standbyRecipeId: 'plan-b',
        primaryWorker: {
          agent: 'codex',
          provider: 'ext-work-a',
          model: 'ext-work-m',
          trustDomain: 'external',
        },
        standbyWorker: {
          agent: 'codex',
          provider: 'ext-work-b',
          model: 'ext-work-backup',
          trustDomain: 'external',
        },
      },
    });

    // Exhaust ext-work-a worker slot -> activates worker_only duty bound to recipeAId.
    hub.quota.record({
      agent: 'codex',
      providerId: 'ext-work-a',
      modelGroup: 'ext-work-m',
      code: 'quota_exhausted',
      resetsAt: new Date(nowMs + 3_600_000).toISOString(),
      nowMs,
    });
    await until(
      async () => Boolean((await hub.standby.getStatus()).activeWorkerStandby),
      'worker standby activated',
    );
    assert.equal((await hub.standby.getStatus()).activeWorkerStandby?.primaryRecipeId, recipeAId);

    // Control check: matching recipe + matching work profile -> overrides to ext-work-b.
    await hub.matters.dispatchMatterSession({
      matterId: matterA.id,
      supervisorSessionId: leadExtId,
      mode: 'work',
      goal: 'matching override',
      text: 'should route to ext-work-b',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(rt.createdCalls.at(-1)?.provider, 'ext-work-b');

    // P0-3 Case 1: User customizes `work` role to internal provider -> MUST NOT overwrite!
    await hub.matters.updateSettings({
      dispatchProfiles: {
        coordinator: { agent: 'codex', provider: 'ext-work-a', model: 'ext-lead-m' },
        work: { agent: 'codex', provider: 'corp-internal-work', model: 'corp-m' },
      },
    });
    await hub.matters.dispatchMatterSession({
      matterId: matterA.id,
      supervisorSessionId: leadExtId,
      mode: 'work',
      goal: 'internal role override protection',
      text: 'must keep corp-internal-work',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(
      rt.createdCalls.at(-1)?.provider,
      'corp-internal-work',
      'P0-3: per-role internal provider MUST NOT be overwritten by external standby worker',
    );

    // P0-3 Case 2: Restore work profile to ext-work-a under recipeAId and mark matterA internal -> MUST block with 403!
    await hub.matters.updateSettings({
      dispatchProfiles: {
        coordinator: { agent: 'codex', provider: 'ext-work-a', model: 'ext-lead-m' },
        work: { agent: 'codex', provider: 'ext-work-a', model: 'ext-work-m' },
      },
    });
    const pol1 = (await hub.standby.getPolicy()).policy;
    await hub.standby.updatePolicy({
      expectedRevision: pol1.revision,
      matterOverrides: { [matterA.id]: { trustDomain: 'internal' } },
    });
    const createdBeforeBlocked = rt.createdCalls.length;
    await assert.rejects(
      hub.matters.dispatchMatterSession({
        matterId: matterA.id,
        supervisorSessionId: leadExtId,
        mode: 'work',
        goal: 'internal matter blocked',
        text: 'must be blocked by strictTrustDomain',
        delegate: true,
        worktree: 'none',
      }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'trust_domain_blocked',
    );
    assert.equal(rt.createdCalls.length, createdBeforeBlocked);

    // Clear matter override & flip source provider ext-work-a to internal -> ALSO blocked with 403!
    const pol2 = (await hub.standby.getPolicy()).policy;
    await hub.standby.updatePolicy({
      expectedRevision: pol2.revision,
      matterOverrides: {},
    });
    await putProvider('ext-work-a', 'internal');
    await assert.rejects(
      hub.matters.dispatchMatterSession({
        matterId: matterA.id,
        supervisorSessionId: leadExtId,
        mode: 'work',
        goal: 'internal source provider blocked',
        text: 'must be blocked when live source provider flips to internal',
        delegate: true,
        worktree: 'none',
      }),
      (err: unknown) =>
        err instanceof PierClientError && err.status === 403 && err.code === 'trust_domain_blocked',
    );
    assert.equal(rt.createdCalls.length, createdBeforeBlocked);
    await putProvider('ext-work-a', 'external');

    // P0-3 Case 3: Switch active recipe to recipeCId (different recipeId!), then even if `work`
    // is configured to ext-work-a, the stale worker duty bound to recipeAId MUST NOT apply!
    await applyCustomRecipe(recipeCId);
    await hub.matters.updateSettings({
      dispatchProfiles: {
        coordinator: { agent: 'codex', provider: 'ext-work-c', model: 'ext-lead-m' },
        work: { agent: 'codex', provider: 'ext-work-a', model: 'ext-work-m' },
      },
    });
    await hub.matters.dispatchMatterSession({
      matterId: matterA.id,
      supervisorSessionId: leadExtId,
      mode: 'work',
      goal: 'different recipe protection',
      text: 'must keep ext-work-a under recipeC',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(
      rt.createdCalls.at(-1)?.provider,
      'ext-work-a',
      'P0-3: stale worker duty from recipeA MUST NOT override dispatches under recipeC',
    );

    // Clear worker standby before P1-2 & P1-5 tests.
    await hub.standby.returnRecipe({ scope: 'worker_only', force: true });

    // =========================================================================
    // 2. P1-2: Captain switch & return MUST NEVER bypass Captain generation state machine
    // =========================================================================
    const capStart = await hub.client.requestJson<{
      captain: { id: string; sessionId: string; generation: number };
    }>('/api/plugins/captain/captains/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'F2 Captain',
        cwd: stateDir,
        agent: 'codex',
        provider: 'cap-primary',
        model: 'cap-m1',
      }),
    });
    const capId = capStart.captain.id;
    const capGen1SessionId = capStart.captain.sessionId;
    assert.equal(capStart.captain.generation, 1);

    // Switch Captain Gen 1 -> Gen 2 on cap-backup.
    const capSwitch = await hub.standby.switchChannel({
      sessionId: capGen1SessionId,
      agent: 'codex',
      provider: 'cap-backup',
      model: 'cap-m2',
    });
    const capGen2SessionId = capSwitch.newSessionId;
    assert.equal(capSwitch.duty.targetKind, 'captain');
    assert.notEqual(capGen2SessionId, capGen1SessionId);
    assert.ok(capSwitch.duty.groupId, 'captain switch must create/join a logical session group');
    const capGroupAfterSwitch = await hub.client.getSessionGroup(capSwitch.duty.groupId);
    assert.equal(capGroupAfterSwitch.activeSessionId, capGen2SessionId);

    // Return Captain to origin channel -> MUST create Gen 3 via executeSessionSuccession,
    // NEVER reactivate retired Gen 1!
    const capReturn = await hub.standby.returnToOrigin({ dutyId: capSwitch.duty.id });
    const capGen3SessionId = capReturn.newSessionId;
    assert.notEqual(
      capGen3SessionId,
      capGen1SessionId,
      'P1-2: retired Captain Gen 1 MUST NEVER be reactivated via SessionGroup bypass',
    );
    assert.notEqual(capGen3SessionId, capGen2SessionId);

    const capGroupAfterReturn = await hub.client.getSessionGroup(capSwitch.duty.groupId);
    assert.equal(capGroupAfterReturn.activeSessionId, capGen3SessionId);

    // Inspect Captain persisted store directly to verify Gen 1 & Gen 2 are retired, Gen 3 is active,
    // and resolveTrustedMcpCaptain accepts Gen 3 while rejecting Gen 1 & Gen 2!
    const makePgDbCtx = () => {
      const pglite = backend.pglite!;
      return {
        driver: 'postgres' as const,
        schema,
        async ping() {
          return true;
        },
        async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
          const res = await pglite.query<T>(sql, params ? [...params] : undefined);
          return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
        },
        async transaction<T>(
          fn: (tx: {
            query<R extends Record<string, unknown>>(
              sql: string,
              params?: readonly unknown[],
            ): Promise<{ rows: R[]; rowCount: number }>;
          }) => Promise<T>,
        ): Promise<T> {
          return pglite.transaction(async (tx) =>
            fn({
              async query<R extends Record<string, unknown>>(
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
    };

    let capStore: CaptainStore;
    if (driver === 'sqlite') {
      capStore = new SqliteCaptainStore(stateDir);
    } else {
      const pgStore = new PostgresCaptainStore(makePgDbCtx());
      await pgStore.init();
      capStore = pgStore;
    }
    try {
      const persistedCap = await capStore.getCaptainById(capId);
      assert.equal(persistedCap?.generation, 3);
      assert.equal(persistedCap?.sessionId, capGen3SessionId);
      const gens = await capStore.listGenerations(capId);
      assert.equal(gens.find((g) => g.generation === 1)?.state, 'retired');
      assert.equal(gens.find((g) => g.generation === 2)?.state, 'retired');
      assert.equal(gens.find((g) => g.generation === 3)?.state, 'active');

      // Gen 3 is accepted by MCP trust check; Gen 1 & Gen 2 are rejected with 409 captain_generation_retired.
      const trustedGen3 = await resolveTrustedMcpCaptain({
        store: capStore,
        callerSessionId: capGen3SessionId,
        requireWrite: true,
      });
      assert.equal(trustedGen3.captain.id, capId);
      for (const retiredSid of [capGen1SessionId, capGen2SessionId]) {
        await assert.rejects(
          resolveTrustedMcpCaptain({
            store: capStore,
            callerSessionId: retiredSid,
            requireWrite: true,
          }),
          (err: unknown) =>
            err instanceof PierError &&
            err.status === 409 &&
            err.code === 'captain_generation_retired',
        );
      }
    } finally {
      if (driver === 'sqlite') await capStore.close();
    }

    // =========================================================================
    // 3. P1-5: Manual group switch, 2-member dissolution (onDissolved), & reinstall reconcile
    //    must clean stale `standby_redirects` so sends to A never misroute to B!
    // =========================================================================
    const readStandbyRedirect = async (fromId: string) => {
      if (driver === 'sqlite') {
        const s = new SqliteStandbyStore(stateDir);
        try {
          return s.getLatestStandaloneRedirect(fromId);
        } finally {
          s.close();
        }
      }
      const s = new PostgresStandbyStore(makePgDbCtx());
      await s.init();
      return s.getLatestStandaloneRedirect(fromId);
    };

    // Standalone reuse check (P1-2 standalone path with expectedRevision): link [soloA, soloB], switch soloA -> soloB reuses soloB!
    const soloGroup = (
      await hub.client.createSessionGroup({
        mode: 'link',
        sourceSessionId: soloA,
        targetSessionId: soloB,
      })
    ).group;
    const createdBeforeSoloReuse = rt.createdCalls.length;
    const soloSwitch1 = await hub.standby.switchChannel({
      sessionId: soloA,
      agent: 'codex',
      provider: 'ext-work-b',
      model: 'ext-m-b',
    });
    assert.equal(soloSwitch1.newSessionId, soloB, 'standalone session still reuses dormant member');
    assert.equal(rt.createdCalls.length, createdBeforeSoloReuse);
    assert.equal((await readStandbyRedirect(soloA))?.targetSessionId, soloB);

    // P1-5 Case 1: Manual Core group switch back to soloA -> cleans standby_redirects(soloA -> soloB)!
    const revBeforeManualBack = (await hub.client.getSessionGroup(soloGroup.groupId)).revision;
    await hub.client.switchSessionGroup(soloGroup.groupId, {
      toSessionId: soloA,
      expectedRevision: revBeforeManualBack,
    });
    assert.equal((await hub.standby.getStatus()).activeDuties.length, 0);
    assert.equal(
      await readStandbyRedirect(soloA),
      undefined,
      'P1-5: manual group switch back to A must delete stale redirect A->B',
    );
    const sendAfterManual = await hub.client.send(
      soloA,
      'direct after manual switch',
      randomUUID(),
    );
    assert.equal(sendAfterManual.nativeId, 'solo-a');

    // P1-5 Case 2: Re-switch soloA -> soloB, then detach soloB dissolving the 2-member group -> onDissolved cleans redirect!
    await hub.standby.switchChannel({
      sessionId: soloA,
      agent: 'codex',
      provider: 'ext-work-b',
      model: 'ext-m-b',
    });
    assert.equal((await readStandbyRedirect(soloA))?.targetSessionId, soloB);
    const revBeforeDissolve = (await hub.client.getSessionGroup(soloGroup.groupId)).revision;
    const detachRes = await hub.client.detachSessionGroupMember(soloGroup.groupId, soloB, {
      expectedRevision: revBeforeDissolve,
    });
    assert.equal(detachRes.dissolved, true);
    assert.equal((await hub.standby.getStatus()).activeDuties.length, 0);
    assert.equal(
      await readStandbyRedirect(soloA),
      undefined,
      'P1-5: 2-member group dissolution (onDissolved) must delete stale redirect A->B',
    );
    const sendAfterDissolve = await hub.client.send(soloA, 'direct after dissolve', randomUUID());
    assert.equal(sendAfterDissolve.nativeId, 'solo-a');

    // P1-5 Case 3: Re-link & switch soloA -> soloB, uninstall Standby, dissolve group offline, reinstall Standby -> reconcileGroups cleans redirect!
    const soloGroup2 = (
      await hub.client.createSessionGroup({
        mode: 'link',
        sourceSessionId: soloA,
        targetSessionId: soloB,
      })
    ).group;
    await hub.standby.switchChannel({
      sessionId: soloA,
      agent: 'codex',
      provider: 'ext-work-b',
      model: 'ext-m-b',
    });
    assert.equal((await readStandbyRedirect(soloA))?.targetSessionId, soloB);

    // Reboot WITHOUT Standby plugin (simulating uninstall/disable) and dissolve group.
    await hub.close();
    hub = await bootDaemon({ includeStandby: false });
    const revOffline = (await hub.client.getSessionGroup(soloGroup2.groupId)).revision;
    const offlineDetach = await hub.client.detachSessionGroupMember(soloGroup2.groupId, soloB, {
      expectedRevision: revOffline,
    });
    assert.equal(offlineDetach.dissolved, true);

    // Reinstall Standby plugin and boot -> startup reconcileGroups MUST converge duty & delete stale redirect!
    await hub.close();
    hub = await bootDaemon({ includeStandby: true });
    assert.equal((await hub.standby.getStatus()).activeDuties.length, 0);
    assert.equal(
      await readStandbyRedirect(soloA),
      undefined,
      'P1-5: reinstall reconcileGroups must delete stale redirect A->B',
    );
    const sendAfterReinstall = await hub.client.send(
      soloA,
      'direct after reinstall reconcile',
      randomUUID(),
    );
    assert.equal(sendAfterReinstall.nativeId, 'solo-a');
  });
}
