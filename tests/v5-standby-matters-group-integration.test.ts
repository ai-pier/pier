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
import { createCaptainPlugin } from '../plugins/captain/src/index.ts';
import { createMattersPlugin, MattersClient } from '../plugins/matters/src/index.ts';
import { createStandbyPlugin, StandbyClient } from '../plugins/standby/src/index.ts';

interface CreatedCall {
  agent: string;
  nativeId: string;
  provider?: string;
  model?: string;
  effort?: string;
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
  const effortById = new Map<string, string>();
  const createdCalls: CreatedCall[] = [];
  const sentCalls: SentCall[] = [];
  let seq = 0;

  const seedSession = (
    agent: string,
    nativeId: string,
    title: string,
    opts?: { provider?: string; model?: string; effort?: string },
  ) => {
    const now = new Date().toISOString();
    if (opts?.provider) providerById.set(nativeId, opts.provider);
    if (opts?.model) modelById.set(nativeId, opts.model);
    if (opts?.effort) effortById.set(nativeId, opts.effort);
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
        const effort = effortById.get(nativeId);
        const messages: Message[] = [
          { id: `u-${nativeId}`, role: 'user', text: '准备推进任务。', at: s.updatedAt },
          { id: `a-${nativeId}`, role: 'assistant', text: '收到，当前空闲待命。', at: s.updatedAt },
        ];
        return {
          session: s,
          ...(provider && { provider }),
          ...((provider || model || effort) && {
            replySelection: {
              ...(provider && { provider }),
              ...(model && { model }),
              ...(effort && { effort }),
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
        const effort = settings?.effort;
        if (provider) providerById.set(nativeId, provider);
        if (model) modelById.set(nativeId, model);
        if (effort) effortById.set(nativeId, effort);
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
          ...(effort && { effort }),
        });
        return { nativeId, turnId: `t-create-${seq}` };
      },
      async send(nativeId: string, text: string) {
        await lookup(nativeId);
        sentCalls.push({ agent, nativeId, text });
        return { nativeId, turnId: `t-send-${randomUUID().slice(0, 8)}` };
      },
    };
  };

  return { sessions, createdCalls, sentCalls, seedSession, makeAdapter };
}

async function openHubStorage(
  driver: 'sqlite' | 'postgres',
  stateDir: string,
): Promise<{ storage: PierHubStorage; close: () => Promise<void> }> {
  if (driver === 'sqlite') {
    const storage = createSqliteHubStorage({ stateDir });
    await storage.init();
    return { storage, close: () => storage.close() };
  }
  const pg = new PGlite();
  const executor: SqlExecutor = {
    async query<T extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await pg.query<T>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  const storage = createPostgresHubStorage({
    stateDir,
    schema: 'pier_v5_test',
    executor,
  });
  await storage.init();
  return {
    storage,
    async close() {
      await storage.close();
      await pg.close();
    },
  };
}

async function expectPierStatus(fn: () => Promise<unknown>, status: number, code: string) {
  await assert.rejects(
    fn,
    (err: unknown) => err instanceof PierClientError && err.status === status && err.code === code,
    `expected HTTP ${status} ${code}`,
  );
}

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] V5 Phase C: matter: logical targeting, bidirectional G<->M sync, Captain logical route, 3-state standby, strict recovery proof, return-recipe & trustDomain`, async (t) => {
    const stateDir = await mkdtemp(join(tmpdir(), `pier-v5-int-${driver}-`));
    let nowMs = Date.parse('2027-01-02T01:00:00.000Z');
    const rt = createHarnessRuntime(stateDir);

    rt.seedSession('codex', 'lead-a', '主控 A', { provider: 'corp-a', model: 'model-lead-a' });
    rt.seedSession('codex', 'lead-b', '主控 B', { provider: 'corp-b', model: 'model-lead-b' });
    rt.seedSession('claude', 'lead-c', '主控 C', { provider: 'corp-c', model: 'model-lead-c' });
    rt.seedSession('codex', 'lead-dual-2', '第二主控', { provider: 'corp-a' });
    rt.seedSession('codex', 'cap-1', '船长主控', { provider: 'corp-a' });

    let quotaRemainingByProvider: Record<string, number | undefined> = {};
    const quotaPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'v5-test-quota',
      name: 'V5 Test Quota',
      server(host) {
        host.registerQuotaOverviewProvider?.(async () => [
          {
            deviceId: 'local',
            status: 'ready' as const,
            views: Object.entries(quotaRemainingByProvider)
              .filter(([, pct]) => pct !== undefined)
              .map(([providerId, pct]) => ({
                target: {
                  deviceId: 'local',
                  sourceBindingId: providerId,
                  owner: { kind: 'provider' as const, providerId },
                  quotaScopeId: `scope-${providerId}`,
                  accountGeneration: 'gen-1',
                },
                capabilities: { active: 'supported' as const, passive: false },
                freshness: 'fresh' as const,
                connectivity: 'online' as const,
                fetchedAt: new Date(nowMs).toISOString(),
                current: {
                  kind: 'available' as const,
                  snapshot: {
                    version: 1 as const,
                    target: {
                      deviceId: 'local',
                      sourceBindingId: providerId,
                      owner: { kind: 'provider' as const, providerId },
                      quotaScopeId: `scope-${providerId}`,
                      accountGeneration: 'gen-1',
                    },
                    label: providerId,
                    observedAt: new Date(nowMs).toISOString(),
                    completeness: 'complete' as const,
                    windows: [
                      {
                        id: 'w1',
                        label: '5h',
                        metric: {
                          kind: 'percent' as const,
                          usedPercent: 100 - pct!,
                          remainingPercent: pct!,
                        },
                        modelMatch: { kind: 'all' as const },
                        source: 'active' as const,
                        observedAt: new Date(nowMs).toISOString(),
                        windowSeconds: 18000,
                      },
                    ],
                  },
                },
              })),
          },
        ]);
      },
    };

    const { storage, close: closeStorage } = await openHubStorage(driver, stateDir);
    const quotaExhaustions = new QuotaExhaustionStore(stateDir, { clock: () => nowMs });
    const service = new PierService(
      [
        {
          adapter: rt.makeAdapter('codex', ['openai-responses']),
          source: join(stateDir, 'codex'),
          trustDomain: 'internal',
        },
        {
          adapter: rt.makeAdapter('claude', ['anthropic-messages']),
          source: join(stateDir, 'claude'),
          trustDomain: 'internal',
        },
      ],
      () => true,
    );

    const app = buildServer({
      service,
      journal: storage.journal,
      storage,
      quotaExhaustions,
      plugins: [
        createMattersPlugin({ coalesceMs: 20 }),
        createStandbyPlugin({ clock: () => nowMs }),
        createCaptainPlugin(),
        quotaPlugin,
      ],
    });
    const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
    const client = new PierClient({ baseUrl, token: storage.journal.token });
    const matters = new MattersClient(client);
    const standby = new StandbyClient(client);

    t.after(async () => {
      await app.close();
      quotaExhaustions.close();
      await closeStorage();
      await rm(stateDir, { recursive: true, force: true });
    });

    // Register internal & external proxy providers
    for (const p of [
      {
        id: 'corp-a',
        label: 'Internal A',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        defaultModel: 'model-lead-a',
      },
      {
        id: 'corp-b',
        label: 'Internal B',
        wireApi: 'openai-responses',
        trustDomain: 'internal',
        defaultModel: 'model-lead-b',
      },
      {
        id: 'corp-c',
        label: 'Internal C',
        wireApi: 'anthropic-messages',
        trustDomain: 'internal',
        defaultModel: 'model-lead-c',
      },
      {
        id: 'corp-worker-a',
        label: 'Internal Worker A',
        wireApi: 'anthropic-messages',
        trustDomain: 'internal',
        defaultModel: 'model-worker-a',
      },
      {
        id: 'corp-worker-b',
        label: 'Internal Worker B',
        wireApi: 'anthropic-messages',
        trustDomain: 'internal',
        defaultModel: 'model-worker-b',
      },
      {
        id: 'ext-worker',
        label: 'External Worker',
        wireApi: 'anthropic-messages',
        trustDomain: 'external',
        defaultModel: 'model-ext',
      },
    ]) {
      await client.requestJson(`/api/providers/${p.id}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          label: p.label,
          wireApi: p.wireApi,
          baseUrl: `https://${p.id}.example.test/v1`,
          defaultModel: p.defaultModel,
          trustDomain: p.trustDomain,
        }),
      });
    }

    const listed = (await service.list()).sessions;
    const idOf = (nativeId: string) => {
      const found = listed.find((s) => s.nativeId === nativeId);
      assert.ok(found, `session ${nativeId} should exist`);
      return found.id;
    };
    const leadA = idOf('lead-a');
    const leadB = idOf('lead-b');
    const leadC = idOf('lead-c');
    const leadDual2 = idOf('lead-dual-2');

    // === 1. matter:<id> logical targeting (normal / archived 404 / no-lead 409 / dual-lead 409) ===
    const emptyMatter = await matters.createMatter({ title: 'No Lead Matter' });
    await expectPierStatus(
      () => client.send(`matter:${emptyMatter.id}`, 'hello no lead', randomUUID()),
      409,
      'coordinator_unavailable',
    );

    const archivedMatter = await matters.createMatter({ title: 'Archived Matter' });
    await matters.updateMatter(archivedMatter.id, { status: 'archived' });
    await expectPierStatus(
      () => client.send(`matter:${archivedMatter.id}`, 'hello archived', randomUUID()),
      404,
      'matter_not_found',
    );

    const dualMatter = await matters.createMatter({ title: 'Dual Lead Matter' });
    await matters.assignSessionMatter(dualMatter.id, {
      sessionId: leadDual2,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await matters.assignSessionMatter(dualMatter.id, {
      sessionId: leadC,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await expectPierStatus(
      () => client.send(`matter:${dualMatter.id}`, 'hello dual', randomUUID()),
      409,
      'ambiguous_coordinator',
    );

    // Clean up leadC binding before using it in main matter
    await matters.assignSessionMatter(dualMatter.id, {
      sessionId: leadC,
      role: 'member',
      contextMode: 'organize',
    });

    // === 2. Main Matter + Bidirectional G <-> M Sync (zero split, zero re-entrancy, cycle rollback) ===
    const mainMatter = await matters.createMatter({ title: 'V5 Core Matter' });
    await matters.assignSessionMatter(mainMatter.id, {
      sessionId: leadA,
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    // Configure 2-tier primary profiles in Matters settings
    await matters.updateSettings({
      dispatchProfiles: {
        coordinator: { agent: 'codex', provider: 'corp-a', model: 'model-lead-a' },
        work: { agent: 'claude', provider: 'corp-worker-a', model: 'model-worker-a' },
        debug: { agent: 'claude', provider: 'corp-worker-a', model: 'model-worker-a' },
      },
    });

    // Logical send to matter:<mainMatter.id> resolves to leadA
    const logicalReceipt1 = await client.send(
      `matter:${mainMatter.id}`,
      'ping lead A via matter:',
      randomUUID(),
    );
    assert.equal(logicalReceipt1.resolvedSessionId, leadA);
    assert.equal(rt.sentCalls.at(-1)?.nativeId, 'lead-a');

    // Dispatch a child worker W1 supervised by leadA
    const dispatchedW1 = await matters.dispatchMatterSession({
      matterId: mainMatter.id,
      supervisorSessionId: leadA,
      mode: 'work',
      goal: 'Initial worker task',
      text: 'Implement step 1',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(rt.createdCalls.at(-1)?.agent, 'claude');
    assert.equal(rt.createdCalls.at(-1)?.provider, 'corp-worker-a');
    const childW1SessionId = dispatchedW1.receipt.sessionId!;
    assert.ok(childW1SessionId);

    // Handover via Matters (leadA -> leadB) must sync into Core SessionGroup
    await matters.handoverCoordinator(mainMatter.id, {
      fromSessionId: leadA,
      toSessionId: leadB,
      notify: false,
    });
    const groupsAfterM1 = (await client.listSessionGroups()).groups;
    const mainGroup1 = groupsAfterM1.find((g) => g.activeSessionId === leadB);
    assert.ok(mainGroup1, 'matter_handover should create a Core SessionGroup');
    assert.deepEqual([...mainGroup1.memberSessionIds].sort(), [leadA, leadB].sort());

    // Handover again via Matters (leadB -> leadC) must stay in the SAME groupId (no split!)
    await matters.handoverCoordinator(mainMatter.id, {
      fromSessionId: leadB,
      toSessionId: leadC,
      notify: false,
    });
    const groupsAfterM2 = (await client.listSessionGroups()).groups;
    const mainGroup2 = groupsAfterM2.find((g) => g.groupId === mainGroup1.groupId);
    assert.ok(mainGroup2, 'second matter_handover must keep the exact same groupId');
    assert.equal(mainGroup2.activeSessionId, leadC);
    assert.deepEqual([...mainGroup2.memberSessionIds].sort(), [leadA, leadB, leadC].sort());

    // Sending to inactive physical member leadA must fail with 409 session_group_inactive_member
    await expectPierStatus(
      () => client.send(leadA, 'stale physical write', randomUUID()),
      409,
      'session_group_inactive_member',
    );

    // Reverse sync: SessionGroup.switchActive(groupId, leadA) must atomically hand coordinator + delegation back to leadA
    await client.switchSessionGroup(mainGroup2.groupId, {
      toSessionId: leadA,
      expectedActiveSessionId: leadC,
      expectedRevision: mainGroup2.revision,
      reason: 'test_reverse_sync',
    });
    const roleA = await client.requestJson<{ role?: string }>(
      `/api/matters/sessions/${encodeURIComponent(leadA)}/role`,
    );
    const roleC = await client.requestJson<{ role?: string }>(
      `/api/matters/sessions/${encodeURIComponent(leadC)}/role`,
    );
    assert.equal(roleA.role, 'coordinator');
    assert.equal(roleC.role, 'member');
    const delAfterReverse = await matters.listDelegations({ matterId: mainMatter.id });
    assert.equal(delAfterReverse[0]?.supervisorSessionId, leadA);

    // Logical send to matter:<mainMatter.id> now lands on leadA with groupId attached
    const logicalReceipt2 = await client.send(
      `matter:${mainMatter.id}`,
      'ping after reverse sync',
      randomUUID(),
    );
    assert.equal(logicalReceipt2.resolvedSessionId, leadA);
    assert.equal(logicalReceipt2.groupId, mainGroup2.groupId);

    // Verify invalid 2-hop cycle switch via SessionGroup (leadA -> childW1 -> grandChildW2) is rejected & rolled back (409 delegation_cycle)
    const dispatchedW2 = await matters.dispatchMatterSession({
      matterId: mainMatter.id,
      supervisorSessionId: childW1SessionId,
      mode: 'work',
      goal: 'Grandchild worker task',
      text: 'Implement step 2 under W1',
      delegate: true,
      worktree: 'none',
    });
    const grandChildW2SessionId = dispatchedW2.receipt.sessionId!;
    assert.ok(grandChildW2SessionId);
    await client.addSessionGroupMember(mainGroup2.groupId, {
      mode: 'link',
      sessionId: grandChildW2SessionId,
    });
    const groupBeforeCycle = await client.getSessionGroup(mainGroup2.groupId);
    await expectPierStatus(
      () =>
        client.switchSessionGroup(mainGroup2.groupId, {
          toSessionId: grandChildW2SessionId,
          expectedActiveSessionId: leadA,
          expectedRevision: groupBeforeCycle.revision,
        }),
      409,
      'delegation_cycle',
    );
    assert.equal((await client.getSessionGroup(mainGroup2.groupId)).activeSessionId, leadA);
    // Detach grandChildW2 from lead group and restore childW1 to member role so mainMatter has 1 sole coordinator
    await client.detachSessionGroupMember(mainGroup2.groupId, grandChildW2SessionId);
    await matters.assignSessionMatter(mainMatter.id, {
      sessionId: childW1SessionId,
      role: 'member',
      contextMode: 'collaborate',
    });

    // === 3. Captain route (dispatch_existing) lands on live active coordinator via matter:<id> ===
    const captainStart = await client.requestJson<{ captain: { id: string; sessionId: string } }>(
      '/api/plugins/captain/captains/start',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'V5 QA Captain',
          cwd: stateDir,
          agent: 'codex',
          provider: 'corp-a',
        }),
      },
    );
    assert.ok(captainStart.captain.id);
    // Send a human message to captain so it has an authoritative turnId
    await client.requestJson(`/api/plugins/captain/captains/${captainStart.captain.id}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: '把任务交给 V5 Core Matter 主控', requestId: randomUUID() }),
    });
    // Switch mainMatter active lead to leadB right before captain_route executes
    const groupBeforeCaptain = await client.getSessionGroup(mainGroup2.groupId);
    await client.switchSessionGroup(mainGroup2.groupId, {
      toSessionId: leadB,
      expectedActiveSessionId: leadA,
      expectedRevision: groupBeforeCaptain.revision,
    });
    const evBeforeCap = await client.requestJson<{
      candidates: Array<{
        matterId: string;
        status: string;
        activeCoordinatorSessionId: string | null;
      }>;
    }>(`/api/matters/routing-evidence?matterIds=${encodeURIComponent(mainMatter.id)}`);
    assert.equal(evBeforeCap.candidates[0]?.activeCoordinatorSessionId, leadB);
    const capRouteRes = await client.requestJson<{
      routeId: string;
      state: string;
      receipt?: { targetSessionId: string };
    }>('/api/agent/tools/captain_route', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pier-mcp-session-id': captainStart.captain.sessionId,
      },
      body: JSON.stringify({
        action: 'dispatch_existing',
        matterId: mainMatter.id,
        itemKey: 'v5-logical-route-1',
        intent: 'Verify logical target delivery to active leadB',
      }),
    });
    assert.equal(capRouteRes.state, 'delivered');
    assert.equal(capRouteRes.receipt?.targetSessionId, leadB);
    assert.equal(rt.sentCalls.at(-1)?.nativeId, 'lead-b');

    // Switch back to leadA for 3-state standby tests
    const groupBeforeStandby = await client.getSessionGroup(mainGroup2.groupId);
    await client.switchSessionGroup(mainGroup2.groupId, {
      toSessionId: leadA,
      expectedActiveSessionId: leadB,
      expectedRevision: groupBeforeStandby.revision,
    });

    // === 4. Standby self-link (400) & cycle detection (409) ===
    const initialPolicy = (await standby.getPolicy()).policy;
    await expectPierStatus(
      () =>
        standby.updatePolicy({
          expectedRevision: initialPolicy.revision,
          linkedRecipe: {
            primaryRecipeId: 'recipe-A',
            standbyRecipeId: 'recipe-A',
          },
        }),
      400,
      'standby_recipe_self_link',
    );
    await expectPierStatus(
      () =>
        standby.updatePolicy({
          expectedRevision: initialPolicy.revision,
          recipeLinks: { 'recipe-A': 'recipe-B', 'recipe-B': 'recipe-A' },
        }),
      409,
      'standby_recipe_cycle',
    );
    await expectPierStatus(
      () =>
        standby.updatePolicy({
          expectedRevision: initialPolicy.revision,
          recipeLinks: {
            'recipe-A': 'recipe-B',
            'recipe-B': 'recipe-C',
            'recipe-C': 'recipe-A',
          },
        }),
      409,
      'standby_recipe_cycle',
    );

    // Save valid linkedRecipe A -> B (lead: corp-a/model-lead-a -> corp-b/model-lead-b; worker: corp-worker-a -> corp-worker-b)
    const savedPolicy = (
      await standby.updatePolicy({
        enabled: true,
        hysteresisMinutes: 30,
        recoveryMinRemainPct: 20,
        returnMode: 'confirm',
        strictTrustDomain: true,
        expectedRevision: initialPolicy.revision,
        linkedRecipe: {
          primaryRecipeId: 'recipe-A',
          primaryRecipeName: '主力方案 A',
          primaryLead: {
            agent: 'codex',
            provider: 'corp-a',
            model: 'model-lead-a',
            trustDomain: 'internal',
          },
          primaryWorker: {
            agent: 'claude',
            provider: 'corp-worker-a',
            model: 'model-worker-a',
            trustDomain: 'internal',
          },
          standbyRecipeId: 'recipe-B',
          standbyRecipeName: '替补方案 B',
          standbyLead: {
            agent: 'codex',
            provider: 'corp-b',
            model: 'model-lead-b',
            trustDomain: 'internal',
          },
          standbyWorker: {
            agent: 'claude',
            provider: 'corp-worker-b',
            model: 'model-worker-b',
            trustDomain: 'internal',
          },
        },
      })
    ).policy;
    assert.equal(savedPolicy.linkedRecipe?.standbyRecipeId, 'recipe-B');

    // === 5. 3-State Failover: State 2 (worker_only) — lead untouched, work dispatched to standbyWorker ===
    const handoffCountBeforeWorker = (await client.getSessionGroup(mainGroup2.groupId))
      .handoffHistory.length;
    quotaExhaustions.record({
      agent: 'claude',
      providerId: 'corp-worker-a',
      modelGroup: 'model-worker-a',
      code: 'quota_exhausted',
      resetsAt: new Date(nowMs + 40 * 60_000).toISOString(),
      nowMs,
    });
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeWorkerStandby) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const statusWorkerOnly = await standby.getStatus();
    assert.ok(
      statusWorkerOnly.activeWorkerStandby,
      'worker_only should persist activeWorkerStandby',
    );
    assert.equal(statusWorkerOnly.activeDuties.length, 0, 'lead must NOT switch on worker_only');
    assert.equal(statusWorkerOnly.effectiveRoleScope, 'worker_only');
    assert.equal(
      (await client.getSessionGroup(mainGroup2.groupId)).activeSessionId,
      leadA,
      'lead publicId unchanged on worker_only',
    );
    assert.equal(
      (await client.getSessionGroup(mainGroup2.groupId)).handoffHistory.length,
      handoffCountBeforeWorker,
      'lead handoff history +0 on worker_only',
    );

    // Dispatching work child MUST automatically override to corp-worker-b/model-worker-b!
    await matters.dispatchMatterSession({
      matterId: mainMatter.id,
      supervisorSessionId: leadA,
      mode: 'work',
      goal: 'Worker standby task',
      text: 'Run on standby worker',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(rt.createdCalls.at(-1)?.provider, 'corp-worker-b');
    assert.equal(rt.createdCalls.at(-1)?.model, 'model-worker-b');

    // === 6. 3-State Failover: Escalate to State 3 (both) — lead exhausts too, reuses dormant leadB in same group ===
    const createdBeforeLeadSwitch = rt.createdCalls.length;
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      modelGroup: 'model-lead-a',
      code: 'quota_exhausted',
      nowMs,
    });
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeDuties.length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const statusBoth = await standby.getStatus();
    assert.equal(statusBoth.effectiveRoleScope, 'both');
    assert.equal(statusBoth.activeDuties.length, 1);
    assert.equal(statusBoth.activeDuties[0]!.roleScope, 'both');
    assert.equal(statusBoth.activeDuties[0]!.groupId, mainGroup2.groupId);
    // Dormant leadB in mainGroup2 was REUSED (0 redundant session clones!)
    assert.equal(statusBoth.activeDuties[0]!.standbySessionId, leadB);
    assert.equal(
      rt.createdCalls.length,
      createdBeforeLeadSwitch,
      'must reuse dormant leadB member',
    );
    assert.equal((await client.getSessionGroup(mainGroup2.groupId)).activeSessionId, leadB);

    // === 7. Strict Recovery Proof + Hysteresis Boundary (QA-5.7 / QA-5.8) ===
    // 7a. H - 1ms with 80% remaining -> must NOT promote
    quotaRemainingByProvider = { 'corp-a': 80 };
    nowMs += 30 * 60_000 - 1;
    quotaExhaustions.clear('codex', 'corp-a', 'turn_succeeded', nowMs);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal((await standby.getStatus()).activeDuties[0]?.status, 'on_duty');

    // 7b. H + 1ms with missing remainingPercent (confirm mode!) -> must NOT promote!
    quotaRemainingByProvider = {};
    nowMs += 2;
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      modelGroup: 'model-lead-a',
      code: 'quota_exhausted',
      nowMs,
    });
    quotaExhaustions.clear('codex', 'corp-a', 'turn_succeeded', nowMs);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      (await standby.getStatus({ matterId: mainMatter.id })).activeDuties[0]?.status,
      'on_duty',
      'QA-5.8: confirm mode with recoveryMinRemainPct>0 MUST NOT promote without numeric remainingPercent',
    );

    // 7c. H + 1ms with 19% (< 20%) -> must NOT promote
    quotaRemainingByProvider = { 'corp-a': 19 };
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      modelGroup: 'model-lead-a',
      code: 'quota_exhausted',
      nowMs,
    });
    quotaExhaustions.clear('codex', 'corp-a', 'turn_succeeded', nowMs);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(
      (await standby.getStatus({ matterId: mainMatter.id })).activeDuties[0]?.status,
      'on_duty',
    );

    // 7d. H + 1ms with 20% (>= 20%) -> promotes ONLY lead to origin_recovered (worker still exhausted!)
    quotaRemainingByProvider = { 'corp-a': 20 };
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      modelGroup: 'model-lead-a',
      code: 'quota_exhausted',
      nowMs,
    });
    quotaExhaustions.clear('codex', 'corp-a', 'turn_succeeded', nowMs);
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus({ matterId: mainMatter.id });
      if (st.activeDuties[0]?.status === 'origin_recovered') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const statusPartialRecovered = await standby.getStatus({ matterId: mainMatter.id });
    assert.equal(statusPartialRecovered.activeDuties[0]?.status, 'origin_recovered');
    assert.equal(statusPartialRecovered.activeWorkerStandby?.status, 'on_duty');

    // === 8. Partial Recovery Return (QA-5.9 / QA-5.10): returns ONLY lead to exact originSessionId (leadA), keeps worker on standby ===
    const createdBeforeReturn = rt.createdCalls.length;
    const partialRet = await standby.returnRecipe();
    assert.equal(partialRet.returnedLeadDutyIds.length, 1);
    assert.equal(partialRet.returnedWorker, false, 'still-exhausted worker must NOT be returned');
    assert.equal(partialRet.remainingWorkerActive, true);
    assert.deepEqual(partialRet.newSessionIds, [leadA]);
    assert.equal(
      rt.createdCalls.length,
      createdBeforeReturn,
      'return must switch back to originSessionId without cloning',
    );
    assert.equal((await client.getSessionGroup(mainGroup2.groupId)).activeSessionId, leadA);
    assert.equal(
      (
        await client.requestJson<{ role?: string }>(
          `/api/matters/sessions/${encodeURIComponent(leadA)}/role`,
        )
      ).role,
      'coordinator',
    );

    // Now recover worker with 50% remaining -> return-recipe clears worker standby -> next work dispatch uses corp-worker-a!
    quotaRemainingByProvider = { 'corp-a': 80, 'corp-worker-a': 50 };
    quotaExhaustions.clear('claude', 'corp-worker-a', 'turn_succeeded', nowMs);
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeWorkerStandby?.status === 'origin_recovered') break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal((await standby.getStatus()).activeWorkerStandby?.status, 'origin_recovered');
    const workerRet = await standby.returnRecipe();
    assert.equal(workerRet.returnedWorker, true);
    assert.equal(workerRet.remainingWorkerActive, false);

    await matters.dispatchMatterSession({
      matterId: mainMatter.id,
      supervisorSessionId: leadA,
      mode: 'work',
      goal: 'Post-recovery primary worker task',
      text: 'Back on primary worker',
      delegate: true,
      worktree: 'none',
    });
    assert.equal(rt.createdCalls.at(-1)?.provider, 'corp-worker-a');

    // === 9. Model-level vs Shared-pool Scope (QA-5.5) ===
    const polForModelScope = (await standby.getPolicy()).policy;
    await standby.updatePolicy({
      expectedRevision: polForModelScope.revision,
      linkedRecipe: {
        primaryRecipeId: 'recipe-shared',
        primaryLead: {
          agent: 'codex',
          provider: 'corp-a',
          model: 'model-lead-a',
          trustDomain: 'internal',
        },
        primaryWorker: {
          agent: 'codex',
          provider: 'corp-a',
          model: 'model-worker-shared',
          trustDomain: 'internal',
        },
        standbyRecipeId: 'recipe-B',
        standbyLead: {
          agent: 'codex',
          provider: 'corp-b',
          model: 'model-lead-b',
          trustDomain: 'internal',
        },
        standbyWorker: {
          agent: 'claude',
          provider: 'corp-worker-b',
          model: 'model-worker-b',
          trustDomain: 'internal',
        },
      },
    });
    // Exhaust ONLY model-lead-a on shared provider corp-a -> lead_only, worker stays untouched!
    nowMs += 10_000;
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      modelGroup: 'model-lead-a',
      code: 'quota_exhausted',
      nowMs,
    });
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeDuties.length > 0) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    const statusModelScoped = await standby.getStatus();
    assert.equal(statusModelScoped.effectiveRoleScope, 'lead_only');
    assert.equal(statusModelScoped.activeWorkerStandby, null);

    // Clear & trigger shared-pool exhaustion (NO modelGroup!) -> hits BOTH lead and worker!
    await standby.returnRecipe({ force: true });
    quotaExhaustions.clear('codex', 'corp-a', 'cleared', nowMs);
    nowMs += 10_000;
    quotaExhaustions.record({
      agent: 'codex',
      providerId: 'corp-a',
      code: 'quota_exhausted',
      nowMs,
    });
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeDuties.length > 0 && st.activeWorkerStandby) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.equal((await standby.getStatus()).effectiveRoleScope, 'both');
    await standby.returnRecipe({ force: true });
    quotaExhaustions.clear('codex', 'corp-a', 'cleared', nowMs);

    // === 10. Strict Trust Domain Fail-Closed 403 on Worker Standby & Dispatch Override (QA-5.14 / QA-5.15) ===
    const polForTrust = (await standby.getPolicy()).policy;
    await standby.updatePolicy({
      expectedRevision: polForTrust.revision,
      strictTrustDomain: true,
      linkedRecipe: {
        primaryRecipeId: 'recipe-internal',
        primaryLead: {
          agent: 'codex',
          provider: 'corp-a',
          model: 'model-lead-a',
          trustDomain: 'internal',
        },
        primaryWorker: {
          agent: 'claude',
          provider: 'corp-worker-a',
          model: 'model-worker-a',
          trustDomain: 'internal',
        },
        standbyRecipeId: 'recipe-external',
        standbyLead: {
          agent: 'codex',
          provider: 'corp-b',
          model: 'model-lead-b',
          trustDomain: 'internal',
        },
        standbyWorker: {
          agent: 'claude',
          provider: 'ext-worker',
          model: 'model-ext',
          trustDomain: 'external',
        },
      },
    });
    nowMs += 10_000;
    quotaExhaustions.record({
      agent: 'claude',
      providerId: 'corp-worker-a',
      modelGroup: 'model-worker-a',
      code: 'quota_exhausted',
      resetsAt: new Date(nowMs + 40 * 60_000).toISOString(),
      nowMs,
    });
    await new Promise((r) => setTimeout(r, 80));
    const trustStatus = await standby.getStatus();
    assert.equal(
      trustStatus.activeWorkerStandby,
      null,
      'strictTrustDomain=true MUST block internal -> external worker standby activation',
    );
    assert.ok(
      trustStatus.events.some((ev) => ev.kind === 'trust_domain_blocked'),
      'trust_domain_blocked audit event must be recorded',
    );

    // Also test live re-verification at dispatch time (QA-5.15):
    // Activate internal worker standby corp-worker-b, then mutate corp-worker-b to external -> dispatch MUST fail 403!
    quotaExhaustions.clear('claude', 'corp-worker-a', 'cleared', nowMs);
    const polForLiveTrust = (await standby.getPolicy()).policy;
    await standby.updatePolicy({
      expectedRevision: polForLiveTrust.revision,
      linkedRecipe: {
        primaryRecipeId: 'recipe-internal',
        primaryWorker: {
          agent: 'claude',
          provider: 'corp-worker-a',
          model: 'model-worker-a',
          trustDomain: 'internal',
        },
        standbyRecipeId: 'recipe-internal-b',
        standbyWorker: {
          agent: 'claude',
          provider: 'corp-worker-b',
          model: 'model-worker-b',
          trustDomain: 'internal',
        },
      },
    });
    nowMs += 10_000;
    quotaExhaustions.record({
      agent: 'claude',
      providerId: 'corp-worker-a',
      modelGroup: 'model-worker-a',
      code: 'quota_exhausted',
      resetsAt: new Date(nowMs + 40 * 60_000).toISOString(),
      nowMs,
    });
    for (let i = 0; i < 30; i++) {
      const st = await standby.getStatus();
      if (st.activeWorkerStandby) break;
      await new Promise((r) => setTimeout(r, 30));
    }
    assert.ok((await standby.getStatus()).activeWorkerStandby);

    // Mutate live provider trustDomain of corp-worker-b from internal -> external
    await client.requestJson('/api/providers/corp-worker-b', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        label: 'Externalized Worker B',
        wireApi: 'anthropic-messages',
        baseUrl: 'https://corp-worker-b.example.test/v1',
        defaultModel: 'model-worker-b',
        trustDomain: 'external',
      }),
    });
    await expectPierStatus(
      () =>
        matters.dispatchMatterSession({
          matterId: mainMatter.id,
          supervisorSessionId: leadA,
          mode: 'work',
          goal: 'Should be blocked by live trustDomain re-check',
          text: 'Blocked dispatch',
          delegate: true,
          worktree: 'none',
        }),
      403,
      'trust_domain_blocked',
    );
  });
}
