import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import type {
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import {
  PostgresCaptainStore,
  SqliteCaptainStore,
  evaluateCaptainScope,
  type CaptainStore,
} from '../plugins/captain/src/index.ts';
import { MattersStore, PostgresMattersStore } from '../plugins/matters/src/index.ts';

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

async function runCaptainStoreSymmetrySuite(
  label: string,
  createPair: () => Promise<{
    store: CaptainStore;
    reopen: () => Promise<CaptainStore>;
    corruptScopeRaw: (captainId: string) => Promise<void>;
    cleanup: () => Promise<void>;
  }>,
) {
  test(`CaptainStore dual-DB symmetry (${label})`, async () => {
    const ctx = await createPair();
    let store = ctx.store;
    try {
      const wsId = 'ws-test';
      const ownerId = 'user-1';
      const cap = await store.createCaptain({
        workspaceId: wsId,
        ownerId,
        id: 'cap-1',
        name: 'Primary Captain',
        agent: 'codex',
        model: 'gpt-5',
        cwd: '/tmp/cap-1',
        sessionId: 'codex.cap-1-gen1',
        generation: 1,
      });
      assert.equal(cap.id, 'cap-1');
      assert.equal(cap.scope.kind, 'all');
      assert.equal(cap.version, 1);

      await store.setDefaultCaptain(wsId, ownerId, cap.id);
      const pref = await store.getPreference(wsId, ownerId);
      assert.equal(pref?.defaultCaptainId, cap.id);

      // Generation & subject persistence
      const genReqId = randomUUID();
      await store.createGeneration({
        captainId: cap.id,
        generation: 1,
        createRequestId: genReqId,
        sessionId: 'codex.cap-1-gen1',
        state: 'active',
        seededAt: new Date().toISOString(),
      });
      const genByReq = await store.getGenerationByRequestId(genReqId);
      assert.equal(genByReq?.sessionId, 'codex.cap-1-gen1');

      await store.saveSubject(cap.id, { id: ownerId, role: 'user' });
      const subj = await store.getSubject(cap.id);
      assert.equal(subj?.subject.id, ownerId);
      assert.equal(subj?.subject.role, 'user');

      // Policy memory
      const pol1 = await store.upsertPolicy(cap.id, 'style', 'concise');
      assert.equal(pol1.revision, 1);
      const pol2 = await store.upsertPolicy(cap.id, 'style', 'brief');
      assert.equal(pol2.revision, 2);
      assert.equal((await store.listPolicies(cap.id)).length, 1);

      // Turns & Routes idempotency
      const turn = await store.createTurn({
        id: randomUUID(),
        captainId: cap.id,
        generation: 1,
        sourceTurnId: 'turn-1',
        inputRequestId: randomUUID(),
        inputRef: 'split task A and B',
      });
      assert.equal(turn.sourceTurnId, 'turn-1');

      const routeA = await store.createRoute({
        id: randomUUID(),
        captainId: cap.id,
        generation: 1,
        sourceTurnId: 'turn-1',
        itemKey: 'item-a',
        action: 'ask_user',
        state: 'waiting_user_confirmation',
        intentRef: 'Update retry threshold',
      });
      assert.equal(routeA.created, true);

      // Duplicate itemKey in same turn returns existing record
      const routeADup = await store.createRoute({
        id: randomUUID(),
        captainId: cap.id,
        generation: 1,
        sourceTurnId: 'turn-1',
        itemKey: 'item-a',
        action: 'ask_user',
        state: 'waiting_user_confirmation',
        intentRef: 'Update retry threshold',
      });
      assert.equal(routeADup.created, false);
      assert.equal(routeADup.route.id, routeA.route.id);

      // Optimistic choice claiming (concurrent double click)
      const choice = await store.createChoice({
        id: randomUUID(),
        routeId: routeA.route.id,
        captainId: cap.id,
        sourceTurnId: 'turn-1',
        reason: 'ambiguous',
        options: [
          { optionId: 'opt-1', kind: 'dispatch_existing', label: 'Matter A', matterId: 'm-1' },
          { optionId: 'opt-2', kind: 'create_matter', label: 'New Matter', title: 'New' },
        ],
      });
      const claim1 = await store.claimChoice(choice.id, cap.id, 'opt-1', choice.version);
      const claim2 = await store.claimChoice(choice.id, cap.id, 'opt-2', choice.version);
      assert.ok(claim1, 'first choice claim must succeed');
      assert.equal(
        claim2,
        undefined,
        'second concurrent choice claim with stale version must fail',
      );
      assert.equal(claim1.selectedOptionId, 'opt-1');

      // Inbox dedupe & optimistic reply claiming
      const inbox1 = await store.createInboxItem({
        id: randomUUID(),
        captainId: cap.id,
        ownerId,
        matterId: 'm-1',
        matterTitle: 'Gateway Optimization',
        sessionId: 'codex.lead-1',
        sourceTurnId: 'lead-turn-1',
        bucket: 'action_needed',
        priority: 'high',
        summary: 'Should we merge PR #42?',
      });
      assert.equal(inbox1.created, true);
      const inboxDup = await store.createInboxItem({
        id: randomUUID(),
        captainId: cap.id,
        ownerId,
        matterId: 'm-1',
        matterTitle: 'Gateway Optimization',
        sessionId: 'codex.lead-1',
        sourceTurnId: 'lead-turn-1',
        bucket: 'action_needed',
        priority: 'high',
        summary: 'Should we merge PR #42?',
      });
      assert.equal(inboxDup.created, false);
      assert.equal(inboxDup.item.id, inbox1.item.id);

      const replyClaim1 = await store.claimInboxReply(
        inbox1.item.id,
        cap.id,
        inbox1.item.version,
        randomUUID(),
      );
      const replyClaim2 = await store.claimInboxReply(
        inbox1.item.id,
        cap.id,
        inbox1.item.version,
        randomUUID(),
      );
      assert.ok(replyClaim1);
      assert.equal(replyClaim2, undefined);

      // Triage queue single-in-flight batch invariant
      const nowIso = new Date().toISOString();
      await store.enqueueTriage(cap.id, inbox1.item.id, nowIso);
      const batch1 = await store.claimNextTriageBatch(cap.id, nowIso, 'batch-1', 5);
      assert.equal(batch1.length, 1);
      const batch2 = await store.claimNextTriageBatch(cap.id, nowIso, 'batch-2', 5);
      assert.equal(batch2.length, 0, 'single in-flight batch per captain');
      await store.completeTriageBatch('batch-1', 'completed');

      // Cursor & outbox
      await store.saveCursor(wsId, 'upstream-collector', 'epoch-1', 42);
      const cursor = await store.getCursor(wsId, 'upstream-collector');
      assert.equal(cursor?.cursor, 42);

      // Restart recovery via fresh store instance
      await store.close();
      store = await ctx.reopen();
      const restored = await store.getCaptain(wsId, ownerId, cap.id);
      assert.equal(restored?.sessionId, 'codex.cap-1-gen1');
      assert.equal((await store.getCursor(wsId, 'upstream-collector'))?.cursor, 42);
      assert.equal((await store.listAllCaptainSessionIds()).includes('codex.cap-1-gen1'), true);

      // Corrupted scope JSON fails closed
      await ctx.corruptScopeRaw(cap.id);
      const corrupted = await store.getCaptain(wsId, ownerId, cap.id);
      assert.equal(corrupted?.scopeCorrupted, true);
      const decision = evaluateCaptainScope(corrupted!.scope, 'm-1', [], corrupted!.scopeCorrupted);
      assert.equal(decision.visibleDownstream, false);
      assert.equal(decision.visibleUpstream, false);
    } finally {
      await store.close();
      await ctx.cleanup();
    }
  });
}

await runCaptainStoreSymmetrySuite('SQLite', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-sqlite-'));
  const store = new SqliteCaptainStore(dir);
  return {
    store,
    async reopen() {
      return new SqliteCaptainStore(dir);
    },
    async corruptScopeRaw(captainId: string) {
      const db = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'));
      db.prepare('UPDATE captains SET scope_json = ? WHERE id = ?').run('{broken-json', captainId);
      db.close();
    },
    async cleanup() {
      await rm(dir, { recursive: true, force: true });
    },
  };
});

await runCaptainStoreSymmetrySuite('PGlite / PostgreSQL', async () => {
  const pglite = new PGlite();
  await pglite.waitReady;
  const dbCtx = createPgliteDbContext(pglite);
  const store = new PostgresCaptainStore(dbCtx);
  await store.init();
  return {
    store,
    async reopen() {
      const next = new PostgresCaptainStore(dbCtx);
      await next.init();
      return next;
    },
    async corruptScopeRaw(captainId: string) {
      await dbCtx.query('UPDATE public.pier_captain_captains SET scope_json = $1 WHERE id = $2', [
        '{broken-json',
        captainId,
      ]);
    },
    async cleanup() {
      await pglite.close();
    },
  };
});

test('Matters bootstrap-ops persistence symmetry (SQLite + PGlite)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-matters-bops-'));
  const pglite = new PGlite();
  await pglite.waitReady;
  const sqliteStore = new MattersStore(dir);
  const pgStore = new PostgresMattersStore(createPgliteDbContext(pglite));
  await pgStore.init();
  try {
    for (const store of [sqliteStore, pgStore]) {
      const reqId = randomUUID();
      await store.upsertBootstrapOperation({
        requestId: reqId,
        matterId: 'matter-1',
      });
      await store.upsertBootstrapOperation({
        requestId: reqId,
        matterId: 'matter-1',
        coordinatorSessionId: 'codex.coord-1',
        worktree: { managed: true, branch: 'pier/task-1' },
      });
      const op = await store.getBootstrapOperation(reqId);
      assert.equal(op?.matterId, 'matter-1');
      assert.equal(op?.coordinatorSessionId, 'codex.coord-1');
      assert.equal(op?.worktree?.managed, true);
    }
  } finally {
    sqliteStore.close();
    await pgStore.close();
    await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
});
