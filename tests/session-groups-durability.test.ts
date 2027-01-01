import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  formatGroupLogicalTarget,
  type Adapter,
  type Message,
  type NativeSession,
  type Receipt,
} from '../packages/core/src/index.ts';
import type { PierPlugin } from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient, PierClientError } from '../packages/sdk/src/index.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { createPostgresHubStorage } from '../apps/daemon/src/storage/postgres.ts';
import { createSqliteHubStorage } from '../apps/daemon/src/storage/sqlite.ts';
import type { PierHubStorage, SqlExecutor } from '../apps/daemon/src/storage/types.ts';

interface MockRuntimeState {
  sessions: Map<string, NativeSession>;
  messages: Map<string, Message[]>;
  sentCalls: Array<{ nativeId: string; text: string; requestId?: string }>;
  createdCounter: number;
}

function createMockRuntimeState(cwd: string): MockRuntimeState {
  const now = new Date().toISOString();
  const s1: NativeSession = {
    nativeId: 'sess-alpha',
    title: 'Alpha Codex Session',
    cwd,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const s2: NativeSession = {
    nativeId: 'sess-beta',
    title: 'Beta Claude Session',
    cwd,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  const s3: NativeSession = {
    nativeId: 'sess-gamma',
    title: 'Gamma Backup Session',
    cwd,
    updatedAt: now,
    activity: { state: 'idle' },
  };
  return {
    sessions: new Map([
      [s1.nativeId, s1],
      [s2.nativeId, s2],
      [s3.nativeId, s3],
    ]),
    messages: new Map([
      [s1.nativeId, [{ id: 'm-a1', role: 'assistant', text: 'Alpha ready' }]],
      [s2.nativeId, [{ id: 'm-b1', role: 'assistant', text: 'Beta ready' }]],
      [s3.nativeId, [{ id: 'm-g1', role: 'assistant', text: 'Gamma ready' }]],
    ]),
    sentCalls: [],
    createdCounter: 0,
  };
}

function createAdapter(
  agent: string,
  ownedIds: readonly string[],
  state: MockRuntimeState,
): Adapter {
  const owned = new Set(ownedIds);
  const lookup = async (nativeId: string) => {
    const found = state.sessions.get(nativeId);
    if (!found) throw new PierError('session_not_found', `Missing ${nativeId}`, 404);
    return found;
  };
  return {
    agent,
    supportsPierMcp: true,
    async list() {
      return [...state.sessions.values()].filter((s) => owned.has(s.nativeId));
    },
    lookup,
    async read(nativeId) {
      const session = await lookup(nativeId);
      return {
        session,
        messages: state.messages.get(nativeId) ?? [],
        access: { mode: 'reply' },
      };
    },
    async create(cwd, text, _images, _settings, options): Promise<Receipt> {
      const id = `spawned-${agent}-${++state.createdCounter}`;
      owned.add(id);
      const now = new Date().toISOString();
      state.sessions.set(id, {
        nativeId: id,
        title: `Spawned ${agent} #${state.createdCounter}`,
        cwd,
        updatedAt: now,
        activity: { state: 'idle' },
      });
      state.messages.set(id, [
        { id: `u-${id}`, role: 'user', text },
        { id: `a-${id}`, role: 'assistant', text: `Ack ${id}` },
      ]);
      return { nativeId: id, turnId: `turn-${id}`, clientMessageId: options?.requestId };
    },
    async send(nativeId, text, _images, _settings, context): Promise<Receipt> {
      const session = await lookup(nativeId);
      state.sentCalls.push({ nativeId, text, requestId: context?.requestId });
      const list = state.messages.get(nativeId) ?? [];
      list.push({ id: `u-${randomUUID()}`, role: 'user', text });
      list.push({ id: `a-${randomUUID()}`, role: 'assistant', text: `Reply from ${nativeId}` });
      state.messages.set(nativeId, list);
      session.updatedAt = new Date().toISOString();
      return { nativeId, turnId: `turn-${randomUUID()}` };
    },
  };
}

function makePgliteExecutor(db: PGlite): SqlExecutor {
  return {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const result = await db.query(sql, params ? [...params] : undefined);
      return {
        rows: result.rows as TRow[],
        rowCount: result.affectedRows ?? result.rows.length,
      };
    },
  };
}

interface HarnessOptions {
  driver: 'sqlite' | 'postgres';
  stateDir: string;
  pglite?: PGlite;
  runtimeState: MockRuntimeState;
  plugins?: readonly PierPlugin[];
}

async function bootHarness(opts: HarnessOptions) {
  let storage: PierHubStorage;
  if (opts.driver === 'sqlite') {
    storage = createSqliteHubStorage({ stateDir: opts.stateDir });
  } else {
    assert.ok(opts.pglite);
    storage = createPostgresHubStorage({
      stateDir: opts.stateDir,
      schema: 'pier_sg_test',
      executor: makePgliteExecutor(opts.pglite),
    });
  }
  await storage.init();

  const service = new PierService(
    [
      {
        adapter: createAdapter('codex', ['sess-alpha', 'sess-gamma'], opts.runtimeState),
        label: 'Codex',
        source: 'codex-src',
      },
      {
        adapter: createAdapter('claude', ['sess-beta'], opts.runtimeState),
        label: 'Claude Code',
        source: 'claude-src',
      },
    ],
    () => true,
  );

  const app = buildServer({
    service,
    storage,
    journal: storage.journal,
    events: storage.events,
    eventBus: storage.eventBus,
    plugins: opts.plugins ?? [],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const client = new PierClient({ baseUrl, token: storage.journal.token });
  const sessionsList = await client.list();
  const idByNative = new Map(sessionsList.sessions.map((s) => [s.nativeId, s.id]));

  return {
    storage,
    app,
    baseUrl,
    client,
    idByNative,
    async close() {
      await app.close();
    },
  };
}

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] SessionGroup invariants, CAS concurrency, restart durability, orphan prevention, inactive guard, hooks, and logical addressing`, async () => {
    const dir = await mkdtemp(join(tmpdir(), `pier-sg-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;

    const runtimeState = createMockRuntimeState(dir);
    let rejectSwitch = false;
    const switchedLog: Array<{ groupId: string; from: string; to: string }> = [];
    let mockMappedSessionId = '';

    const mockPlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'mock-logical-plugin',
      name: 'Mock Logical Plugin',
      server(host) {
        host.registerSessionGroupSwitchHook?.({
          beforeSwitch(ctx) {
            if (rejectSwitch) {
              throw new PierError(
                'mock_switch_vetoed',
                `Vetoed switch ${ctx.fromSessionId} -> ${ctx.toSessionId}`,
                409,
              );
            }
          },
          onSwitched(ctx) {
            switchedLog.push({
              groupId: ctx.groupId,
              from: ctx.fromSessionId,
              to: ctx.toSessionId,
            });
          },
        });
        host.registerLogicalTargetResolver?.('mock', (targetId, rawTarget) => {
          if (targetId !== 'lead-1' || !mockMappedSessionId) return undefined;
          return {
            targetSessionId: mockMappedSessionId,
            logicalTarget: rawTarget,
            reason: 'mock_resolver',
          };
        });
      },
    };

    let h = await bootHarness({
      driver,
      stateDir: dir,
      pglite,
      runtimeState,
      plugins: [mockPlugin],
    });

    try {
      const alphaId = h.idByNative.get('sess-alpha')!;
      const betaId = h.idByNative.get('sess-beta')!;
      const gammaId = h.idByNative.get('sess-gamma')!;
      assert.ok(alphaId && betaId && gammaId);
      mockMappedSessionId = alphaId;

      // 1. Create a 2-member group via link mode (alpha active, beta inactive)
      const created = await h.client.createSessionGroup({
        mode: 'link',
        sourceSessionId: alphaId,
        targetSessionId: betaId,
        title: 'Dual Harness Group',
      });
      const groupId = created.group.groupId;
      assert.equal(created.group.activeSessionId, alphaId);
      assert.deepEqual(created.group.memberSessionIds, [alphaId, betaId]);
      assert.equal(created.group.revision, 1);

      // 2. Single-session single-group constraint: cannot put beta into a second group with gamma
      await assert.rejects(
        () =>
          h.client.createSessionGroup({
            mode: 'link',
            sourceSessionId: gammaId,
            targetSessionId: betaId,
          }),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'session_group_member_conflict',
      );

      // Wait: createOrJoin with an already-grouped session and a standalone session joins it if groupId isn't conflicting.
      // Let's explicitly verify cross-group conflict by creating another group? First let's add gamma to groupId -> 3 members!
      const withGamma = await h.client.addSessionGroupMember(groupId, {
        mode: 'link',
        sessionId: gammaId,
      });
      assert.equal(withGamma.group.memberSessionIds.length, 3);
      assert.equal(withGamma.group.activeSessionId, alphaId);

      // Also verify direct storage rejects joining a member into a DIFFERENT explicit groupId
      await assert.rejects(
        () =>
          h.storage.sessionGroups!.createOrJoin({
            groupId: 'explicit-other-group',
            activeSessionId: alphaId,
            memberSessionIds: [alphaId, betaId],
          }),
        (err: unknown) =>
          err instanceof PierError &&
          err.status === 409 &&
          err.code === 'session_group_member_conflict',
      );

      // 3. Inactive member write guard: direct send to betaId MUST return 409 session_group_inactive_member
      await assert.rejects(
        () => h.client.send(betaId, 'Direct write to inactive member', randomUUID()),
        (err: unknown) => {
          assert.ok(err instanceof PierClientError);
          assert.equal(err.status, 409);
          assert.equal(err.code, 'session_group_inactive_member');
          const details = err.details as { groupId?: string; activeSessionId?: string } | undefined;
          assert.equal(details?.groupId, groupId);
          assert.equal(details?.activeSessionId, alphaId);
          return true;
        },
      );

      // 3b. Explicit skipGroupActiveCheck allows internal/admin retirement notice
      const retirementReceipt = await h.client.send(betaId, 'Retirement notice', randomUUID(), {
        skipGroupActiveCheck: true,
      });
      assert.equal(retirementReceipt.nativeId, 'sess-beta');

      // 4. Logical addressing BEFORE switch: group:<groupId> and mock:lead-1 both hit alphaId
      const groupTarget = formatGroupLogicalTarget(groupId);
      const sendViaGroupBefore = await h.client.send(groupTarget, 'Hello via group', randomUUID());
      assert.equal(sendViaGroupBefore.resolvedSessionId, alphaId);
      assert.equal(sendViaGroupBefore.groupId, groupId);
      assert.equal(sendViaGroupBefore.logicalTarget, groupTarget);
      assert.equal(runtimeState.sentCalls.at(-1)?.nativeId, 'sess-alpha');

      const readViaGroupBefore = await h.client.read(groupTarget, { recentTurns: 2 });
      assert.equal(readViaGroupBefore.session.id, alphaId);

      const sendViaMockBefore = await h.client.send('mock:lead-1', 'Hello via mock', randomUUID());
      assert.equal(sendViaMockBefore.resolvedSessionId, alphaId);
      assert.equal(sendViaMockBefore.groupId, groupId);
      assert.equal(runtimeState.sentCalls.at(-1)?.nativeId, 'sess-alpha');

      // Unknown prefix fails closed with 404
      await assert.rejects(
        () => h.client.send('unknown:xyz', 'Should fail', randomUUID()),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 404 &&
          err.code === 'logical_target_not_found',
      );

      // 5. beforeSwitch hook rejection atomically rolls back (activeSessionId & revision unchanged)
      const revBeforeVeto = (await h.client.getSessionGroup(groupId)).revision;
      rejectSwitch = true;
      await assert.rejects(
        () =>
          h.client.switchSessionGroup(groupId, {
            toSessionId: betaId,
            expectedRevision: revBeforeVeto,
          }),
        (err: unknown) =>
          err instanceof PierClientError && err.status === 409 && err.code === 'mock_switch_vetoed',
      );
      const afterVeto = await h.client.getSessionGroup(groupId);
      assert.equal(afterVeto.activeSessionId, alphaId);
      assert.equal(afterVeto.revision, revBeforeVeto);
      rejectSwitch = false;

      // 6. Concurrent double switchActive CAS serialization: exactly 1 succeeds, 1 gets 409 conflict
      const raceRev = afterVeto.revision;
      const raceResults = await Promise.allSettled([
        h.client.switchSessionGroup(groupId, {
          toSessionId: betaId,
          expectedActiveSessionId: alphaId,
          expectedRevision: raceRev,
          requestId: 'req-race-beta',
          reason: 'race_beta',
        }),
        h.client.switchSessionGroup(groupId, {
          toSessionId: gammaId,
          expectedActiveSessionId: alphaId,
          expectedRevision: raceRev,
          requestId: 'req-race-gamma',
          reason: 'race_gamma',
        }),
      ]);
      const fulfilled = raceResults.filter((r) => r.status === 'fulfilled');
      const rejected = raceResults.filter((r) => r.status === 'rejected');
      assert.equal(fulfilled.length, 1, 'exactly one concurrent CAS switch must succeed');
      assert.equal(rejected.length, 1, 'the losing concurrent CAS switch must fail with 409');
      const rejectReason = (rejected[0] as PromiseRejectedResult).reason;
      assert.ok(rejectReason instanceof PierClientError);
      assert.equal(rejectReason.status, 409);
      assert.equal(rejectReason.code, 'session_group_conflict');

      // Normalize active to betaId for deterministic assertions below
      const postRace = await h.client.getSessionGroup(groupId);
      if (postRace.activeSessionId !== betaId) {
        await h.client.switchSessionGroup(groupId, {
          toSessionId: betaId,
          expectedRevision: postRace.revision,
          requestId: 'req-norm-beta',
          reason: 'normalize_beta',
        });
      }
      // Idempotent replay with same requestId succeeds cleanly
      const idempotent = await h.client.switchSessionGroup(groupId, {
        toSessionId: betaId,
        requestId: postRace.activeSessionId === betaId ? 'req-race-beta' : 'req-norm-beta',
      });
      assert.equal(idempotent.group.activeSessionId, betaId);
      assert.ok(switchedLog.some((entry) => entry.groupId === groupId && entry.to === betaId));

      // 7. Logical addressing AFTER switch: BOTH group:<groupId> AND mock:lead-1 (still mapped to alphaId!)
      // converge to the group's latest activeSessionId (betaId)!
      const sendViaGroupAfter = await h.client.send(
        groupTarget,
        'After switch group',
        randomUUID(),
      );
      assert.equal(sendViaGroupAfter.resolvedSessionId, betaId);
      assert.equal(sendViaGroupAfter.groupId, groupId);
      assert.equal(runtimeState.sentCalls.at(-1)?.nativeId, 'sess-beta');

      const sendViaMockAfter = await h.client.send(
        'mock:lead-1',
        'After switch mock',
        randomUUID(),
      );
      assert.equal(sendViaMockAfter.resolvedSessionId, betaId);
      assert.equal(sendViaMockAfter.groupId, groupId);
      assert.equal(runtimeState.sentCalls.at(-1)?.nativeId, 'sess-beta');

      // And alphaId is now inactive -> direct write MUST be rejected with 409
      await assert.rejects(
        () => h.client.send(alphaId, 'Stale write to old active', randomUUID()),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'session_group_inactive_member',
      );

      // 8. Restart durability: tear down server & reboot fresh instance against same DB
      await h.close();
      h = await bootHarness({
        driver,
        stateDir: dir,
        pglite,
        runtimeState,
        plugins: [mockPlugin],
      });

      const restoredGroup = await h.client.getSessionGroup(groupId);
      assert.equal(restoredGroup.activeSessionId, betaId);
      assert.equal(restoredGroup.memberSessionIds.length, 3);
      assert.ok(restoredGroup.handoffHistory.length >= 1);

      // Fresh daemon can send immediately via group:<groupId> without listing/opening first
      const postRestartReceipt = await h.client.send(
        groupTarget,
        'Post-restart logical send',
        randomUUID(),
      );
      assert.equal(postRestartReceipt.resolvedSessionId, betaId);
      assert.equal(postRestartReceipt.groupId, groupId);

      // 9. Orphan prevention: strictPromote rejects detaching active without promoteSessionId
      await assert.rejects(
        () =>
          h.client.detachSessionGroupMember(groupId, betaId, {
            strictPromote: true,
          }),
        (err: unknown) =>
          err instanceof PierClientError &&
          err.status === 409 &&
          err.code === 'session_group_promote_required',
      );

      // Detaching active with explicit promoteSessionId=gammaId atomically promotes gammaId & removes betaId
      const detachedActive = await h.client.detachSessionGroupMember(groupId, betaId, {
        promoteSessionId: gammaId,
      });
      assert.equal(detachedActive.dissolved, false);
      assert.equal(detachedActive.promotedSessionId, gammaId);
      assert.equal(detachedActive.group?.activeSessionId, gammaId);
      assert.deepEqual(detachedActive.group?.memberSessionIds, [alphaId, gammaId]);

      // 10. Archiving active member (gammaId) when 2 members remain -> promotes alphaId and dissolves shell group!
      await h.client.setSessionArchived(gammaId, true);
      const afterArchive = await h.client.listSessionGroups();
      assert.equal(afterArchive.groups.length, 0, '1-member shell group must auto-dissolve');

      // Underlying native sessions are 100% intact and alphaId is writable again as standalone
      const alphaDetail = await h.client.read(alphaId, { recentTurns: 2 });
      assert.equal(alphaDetail.session.id, alphaId);
      const standaloneSend = await h.client.send(alphaId, 'Standalone again', randomUUID());
      assert.equal(standaloneSend.nativeId, 'sess-alpha');

      // 11. Spawn mode creates a new cross-runtime session and joins it into a new group
      const spawnedGroup = await h.client.createSessionGroup({
        mode: 'spawn',
        sourceSessionId: alphaId,
        activate: true,
        spawn: {
          agent: 'claude',
          text: 'Continue with Claude',
          requestId: randomUUID(),
        },
      });
      assert.equal(spawnedGroup.group.memberSessionIds.length, 2);
      assert.equal(spawnedGroup.group.activeSessionId, spawnedGroup.addedSessionId);
      assert.notEqual(spawnedGroup.addedSessionId, alphaId);
    } finally {
      await h.close();
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
}
