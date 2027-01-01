import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { PGlite } from '@electric-sql/pglite';
import { openMobileSessionList } from './helpers/mobile-nav.ts';
import {
  PierError,
  type Activity,
  type Adapter,
  type Detail,
  type Message,
  type NativeChange,
  type NativeSession,
  type PierEvent,
  type Receipt,
  type Session,
} from '../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '../packages/core/src/plugin.ts';
import { PierService } from '../packages/core/src/service.ts';
import { PierClient } from '../packages/sdk/src/index.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import {
  createMattersPlugin,
  executeCoordinatorHandover,
  MattersClient,
  MattersStore,
  PostgresMattersStore,
  RecursiveDelegationEngine,
  type MattersStoreLike,
} from '../plugins/matters/src/index.ts';

const execFileAsync = promisify(execFile);
const cliEntry = fileURLToPath(new URL('../apps/daemon/src/cli.ts', import.meta.url));
const webDistDir = fileURLToPath(new URL('../apps/web/dist', import.meta.url));

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 5000, stepMs = 30) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeDirectPluginDb(db: PGlite, schema: string): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await db.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query.bind(exec),
    transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return db.transaction((pgTx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await pgTx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await db.query('SELECT 1');
      return true;
    },
  };
}

async function runStoreHandoverContract(
  label: string,
  createStore: () => Promise<{ store: MattersStoreLike; close: () => Promise<void> }>,
) {
  const { store, close } = await createStore();
  try {
    const matter = await store.createMatter({
      title: `Handover Contract (${label})`,
      summary: 'Verify single-tx handover symmetry',
    });

    // Seed two legacy coordinators (multi-coordinator drift) plus child sessions.
    await store.assignSession(matter.id, {
      sessionId: 'lead-a',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.updateSessionIndex('lead-a', {
      summary: 'Lead A summary preserved',
      tags: ['lead'],
      workState: 'active',
    });
    await store.recordSessionDigest('lead-a', 'Lead A latest digest');
    const leadABefore = (await store.getBinding('lead-a'))!;
    const checkpoint = {
      requestId: 'retirement',
      fromSessionId: 'lead-a',
      checkedAt: new Date().toISOString(),
      sources: [],
    };
    const memory = { key: 'handover-progress', title: '交接快照', content: '已核实' };
    await store.commitProgress({ matterId: matter.id, checkpoint, memory });
    assert.deepEqual(await store.progressCheckpoint(matter.id), checkpoint);
    await assert.rejects(
      async () =>
        store.commitProgress({
          matterId: matter.id,
          checkpoint,
          memory: { ...memory, content: '不应覆盖' },
        }),
      /主控或交接记忆已变化/,
    );
    assert.equal((await store.memory.list(matter.id))[0].content, '已核实');
    await store.upsertMemory(matter.id, { ...memory, content: '人工更新' });
    assert.equal(await store.progressCheckpoint(matter.id), undefined);

    await store.assignSession(matter.id, {
      sessionId: 'lead-stale',
      role: 'coordinator',
      contextMode: 'collaborate',
    });

    await store.assignSession(matter.id, {
      sessionId: 'member-target',
      role: 'member',
      contextMode: 'organize',
    });
    await store.updateSessionIndex('member-target', {
      summary: 'Existing member promoted to lead',
      workState: 'done',
    });
    const targetJoinedAt = (await store.getBinding('member-target'))!.joinedAt;

    const statuses = [
      'active',
      'reviewing',
      'waiting-approval',
      'needs-human',
      'paused-by-human',
    ] as const;
    const openIds: string[] = [];
    for (const [idx, status] of statuses.entries()) {
      const childId = `child-${idx}`;
      const sup = idx === 4 ? 'lead-stale' : 'lead-a';
      const d = await store.createDelegation({
        matterId: matter.id,
        supervisorSessionId: sup,
        childSessionId: childId,
        goal: `Goal for ${status}`,
        maxAutoRounds: 5,
      });
      await store.transitionDelegation(d.id, {
        expected: d,
        status,
        autoRounds: 2,
        lastSummary: `Summary ${status}`,
        pendingCallback: status === 'waiting-approval',
        ...(status === 'needs-human' && {
          escalation: {
            reason: 'Need decision',
            options: ['A', 'B'],
            raisedBy: 'lead-a',
            raisedAt: new Date().toISOString(),
          },
          bumpEscalationRevision: true,
        }),
      });
      openIds.push(d.id);
    }

    // Terminal delegations must keep original supervisor provenance.
    const completedDel = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-a',
      childSessionId: 'child-done',
      goal: 'Completed work',
    });
    await store.updateDelegation(completedDel.id, { status: 'completed' });
    const cancelledDel = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-a',
      childSessionId: 'child-cancelled',
      goal: 'Cancelled work',
    });
    await store.updateDelegation(cancelledDel.id, { status: 'cancelled' });

    // A self-loop delegation (lead-a -> member-target) must close safely when member-target becomes lead.
    const selfLoopDel = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-a',
      childSessionId: 'member-target',
      goal: 'Prepare proxy handover',
    });

    // Execute handover without fromSessionId: consolidates both lead-a & lead-stale to member-target.
    const result = await store.handoverCoordinator(matter.id, { toSessionId: 'member-target' });
    assert.equal(result.matterId, matter.id);
    assert.equal(result.toSessionId, 'member-target');
    assert.equal(result.alreadySoleCoordinator, false);
    assert.deepEqual(result.demotedCoordinatorIds.sort(), ['lead-a', 'lead-stale']);
    assert.equal(result.transferredDelegations.length, 5);

    const leadAAfter = (await store.getBinding('lead-a'))!;
    assert.equal(leadAAfter.role, 'member');
    assert.equal(leadAAfter.workState, 'done');
    assert.equal(leadAAfter.handedOverTo, 'member-target');
    assert.equal(leadAAfter.summary, 'Lead A summary preserved');
    assert.equal(leadAAfter.lastDigest, 'Lead A latest digest');
    assert.equal(leadAAfter.joinedAt, leadABefore.joinedAt);

    const leadStaleAfter = (await store.getBinding('lead-stale'))!;
    assert.equal(leadStaleAfter.role, 'member');
    assert.equal(leadStaleAfter.workState, 'done');
    assert.equal(leadStaleAfter.handedOverTo, 'member-target');

    const newLead = (await store.getBinding('member-target'))!;
    assert.equal(newLead.role, 'coordinator');
    assert.equal(newLead.contextMode, 'collaborate');
    assert.equal(newLead.workState, 'active');
    assert.equal(newLead.handedOverTo, undefined);
    assert.equal(newLead.joinedAt, targetJoinedAt);
    assert.equal(newLead.summary, 'Existing member promoted to lead');

    for (const [idx, id] of openIds.entries()) {
      const updated = (await store.getDelegation(id))!;
      assert.equal(updated.supervisorSessionId, 'member-target');
      assert.equal(updated.status, statuses[idx]);
      assert.equal(updated.autoRounds, 2);
      assert.equal(updated.maxAutoRounds, 5);
      assert.equal(updated.goal, `Goal for ${statuses[idx]}`);
      if (statuses[idx] === 'reviewing' || statuses[idx] === 'waiting-approval') {
        assert.equal(updated.pendingCallback, true);
      }
    }

    assert.equal((await store.getDelegation(completedDel.id))?.supervisorSessionId, 'lead-a');
    assert.equal((await store.getDelegation(cancelledDel.id))?.supervisorSessionId, 'lead-a');
    assert.equal((await store.getDelegation(selfLoopDel.id))?.status, 'completed');

    // Replay same toSessionId is idempotent.
    const replay = await store.handoverCoordinator(matter.id, { toSessionId: 'member-target' });
    assert.equal(replay.alreadySoleCoordinator, true);
    assert.deepEqual(replay.demotedCoordinatorIds, []);
    assert.deepEqual(replay.transferredDelegations, []);

    // Explicit fromSessionId validation: rejecting non-coordinator.
    await assert.rejects(
      async () =>
        await store.handoverCoordinator(matter.id, {
          fromSessionId: 'lead-a',
          toSessionId: 'external-lead',
        }),
      (err: unknown) => err instanceof PierError && err.code === 'invalid_from_coordinator',
    );

    // Handover to brand-new unbound session with explicit fromSessionId binds it as coordinator.
    const second = await store.handoverCoordinator(matter.id, {
      fromSessionId: 'member-target',
      toSessionId: 'external-lead',
    });
    assert.equal(second.alreadySoleCoordinator, false);
    assert.deepEqual(second.demotedCoordinatorIds, ['member-target']);
    assert.equal(second.transferredDelegations.length, 5);
    const externalBinding = (await store.getBinding('external-lead'))!;
    assert.equal(externalBinding.matterId, matter.id);
    assert.equal(externalBinding.role, 'coordinator');
    assert.equal(externalBinding.contextMode, 'collaborate');
    assert.equal(externalBinding.workState, 'active');

    // Deep delegation cycle guard rolls back atomically.
    const cycleDel = await store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'child-0',
      childSessionId: 'deep-leaf',
      goal: 'Nested child',
    });
    assert.ok(cycleDel.id);
    await assert.rejects(
      async () => await store.handoverCoordinator(matter.id, { toSessionId: 'deep-leaf' }),
      (err: unknown) => err instanceof PierError && err.code === 'delegation_cycle',
    );
    // Verify atomic rollback: external-lead is still sole coordinator.
    assert.equal((await store.getBinding('external-lead'))?.role, 'coordinator');
    assert.equal((await store.getBinding('deep-leaf'))?.role, 'member');
  } finally {
    await close();
  }
}

test('store handoverCoordinator: SQLite and PostgreSQL (PGlite) single-transaction symmetry', async () => {
  await runStoreHandoverContract('sqlite', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'pier-handover-sqlite-'));
    const store = new MattersStore(dir);
    return {
      store,
      async close() {
        store.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  });

  await runStoreHandoverContract('postgres', async () => {
    const pg = new PGlite();
    await pg.waitReady;
    const db = makeDirectPluginDb(pg, 'public');
    const store = new PostgresMattersStore(db);
    await store.init();
    return {
      store,
      async close() {
        await store.close();
        await pg.close();
      },
    };
  });
});

test('handover: in-flight reviewing callback rebinds to new lead and ignores stale lead events', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-handover-engine-'));
  const store = new MattersStore(dir);
  const sent: Array<{ sessionId: string; text: string; requestId: string }> = [];
  const emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  let workspaceChanges = 0;

  const sessions: Session[] = [
    {
      id: 'lead-old',
      agent: 'codex',
      nativeId: 'lead-old',
      title: 'Old Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      id: 'lead-new',
      agent: 'claude',
      nativeId: 'lead-new',
      title: 'Proxy Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      id: 'child-1',
      agent: 'codex',
      nativeId: 'child-1',
      title: 'Worker Track',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
  ];

  const host = {
    log() {},
    emitPluginEvent(event: { type: string; payload?: Record<string, unknown> }) {
      emittedEvents.push(event);
    },
    notifyWorkspaceChange() {
      workspaceChanges += 1;
    },
    async listSessions() {
      return { sessions };
    },
    async readSession(sessionId: string): Promise<Detail> {
      const s = sessions.find((item) => item.id === sessionId)!;
      return {
        session: s,
        access: { mode: 'reply' },
        acceptsImages: false,
        messages: [
          {
            id: 'm1',
            role: 'assistant',
            text: 'All tests passed on branch feat/worker-track.',
            at: new Date().toISOString(),
          },
        ],
      };
    },
    async readOperation() {
      return undefined;
    },
    async sendSystemMessage(sessionId: string, text: string, requestId: string): Promise<Receipt> {
      if (sessionId === 'lead-old') {
        throw new PierError('session_not_found', 'Old lead is offline', 404);
      }
      sent.push({ sessionId, text, requestId });
      return {
        nativeId: sessionId,
        sessionId,
        turnId: 'turn-' + requestId.slice(0, 8),
      };
    },
  } as unknown as PierPluginServerHost;

  const engine = new RecursiveDelegationEngine(store, host, { coalesceMs: 10 });
  try {
    const matter = store.createMatter({ title: 'Release Train', summary: 'Ship v1.2' });
    store.upsertMemory(matter.id, {
      key: 'repos',
      title: 'Repos',
      content: 'Main repo guidelines',
    });
    store.assignSession(matter.id, {
      sessionId: 'lead-old',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    store.assignSession(matter.id, {
      sessionId: 'child-done',
      role: 'member',
      contextMode: 'collaborate',
    });
    store.updateSessionIndex('child-done', {
      summary: 'Finished schema migration',
      workState: 'done',
    });

    const del = store.createDelegation({
      matterId: matter.id,
      supervisorSessionId: 'lead-old',
      childSessionId: 'child-1',
      goal: 'Implement cache layer',
    });
    // Put delegation into reviewing (already delivered to old lead, which then stalled).
    const rev = store.transitionDelegation(del.id, {
      expected: del,
      status: 'reviewing',
      autoRounds: 1,
      pendingCallback: true,
      lastSummary: 'Worker finished round 1',
    })!;
    const claimedByOld = store.claimCallbacks({
      supervisor: 'lead-old',
      requestId: randomUUID(),
      candidates: [{ delegation: rev, digest: 'Worker finished round 1' }],
    });
    assert.equal(claimedByOld.length, 1);
    store.transitionDelegation(del.id, {
      expected: claimedByOld[0],
      observation: {
        kind: 'ack',
        receipt: {
          nativeId: 'lead-old',
          sessionId: 'lead-old',
          turnId: 'old-turn-1',
        },
      },
    });

    // Hand over while old lead is offline (fail-open notification) and reviewing is in-flight.
    const handover = await executeCoordinatorHandover({ store, host, wake: engine }, matter.id, {
      toSessionId: 'lead-new',
      note: 'Old lead hit quota limit',
      notify: true,
      askBrief: true,
    });

    assert.equal(handover.alreadySoleCoordinator, false);
    assert.deepEqual(handover.demotedCoordinatorIds, ['lead-old']);
    assert.equal(handover.transferredDelegations.length, 1);
    assert.equal(handover.transferredDelegations[0].supervisorSessionId, 'lead-new');
    assert.equal(handover.transferredDelegations[0].pendingCallback, true);

    // Fail-open notifications: old lead failure recorded, new lead got structured card.
    const oldNotif = handover.notifications.find((n) => n.sessionId === 'lead-old');
    const newNotif = handover.notifications.find((n) => n.sessionId === 'lead-new');
    assert.equal(oldNotif?.status, 'failed');
    assert.equal(oldNotif?.errorCode, 'session_not_found');
    assert.equal(newNotif?.status, 'sent');

    const cardMsg = sent.find((m) => m.text.includes('<pier-matter-handover>'));
    assert.ok(cardMsg, 'new coordinator should receive structured handover card');
    assert.match(cardMsg.text, /memory_keys=repos/);
    assert.match(cardMsg.text, /Implement cache layer/);
    assert.match(cardMsg.text, /Finished schema migration/);
    assert.match(cardMsg.text, /Old lead hit quota limit/);

    assert.ok(
      emittedEvents.some((e) => e.type === 'matter.coordinator_handed_over'),
      'should emit matter.coordinator_handed_over plugin event',
    );
    assert.ok(workspaceChanges >= 1);

    // Late turn.completed from demoted old lead must NOT settle the rebound delegation.
    await engine.handleEvent({
      cursor: 1,
      agent: 'codex',
      source: 'native',
      observedAt: new Date().toISOString(),
      type: 'turn.completed',
      sessionId: 'lead-old',
      turnId: 'old-turn-1',
    });

    // Engine flushes reviewing callback to lead-new (never to lead-old).
    const isCallbackMsg = (m: { sessionId: string; text: string }) =>
      m.sessionId === 'lead-new' && /<pier-matter-events(?:\s+requestId="[^"]+")?>/.test(m.text);
    await waitFor(() => sent.some(isCallbackMsg));
    const cbMsg = sent.find(isCallbackMsg)!;
    assert.match(cbMsg.text, /Implement cache layer/);
    assert.equal(
      sent.filter((m) => m.sessionId === 'lead-old').length,
      0,
      'old lead must never receive callback',
    );
    assert.equal(store.getDelegation(del.id)?.status, 'reviewing');
  } finally {
    engine.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

function createSimpleAdapter(cwd: string) {
  const sessions = new Map<
    string,
    NativeSession & { activity: Activity; messages: Message[]; received: string[] }
  >();
  let observer: ((hint: NativeChange) => void) | undefined;

  function addSession(title: string, nativeId: string = randomUUID()) {
    const now = new Date().toISOString();
    sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: now,
      activity: { state: 'idle' },
      messages: [],
      received: [],
    });
    return nativeId;
  }

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    permissionModes: async () => [{ id: 'review', label: 'Review', description: 'Review' }],
    createModels: async () => ({ models: [] }),
    replyModels: async () => ({ models: [] }),
    async list() {
      return [...sessions.values()].map(({ messages: _m, received: _r, ...rest }) => ({ ...rest }));
    },
    async lookup(nativeId: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      const { messages: _m, received: _r, ...rest } = s;
      return { ...rest };
    },
    async read(nativeId: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      const { messages, received: _r, ...rest } = s;
      return {
        session: { ...rest },
        access: { mode: 'reply' },
        messages: [...messages],
      };
    },
    async send(nativeId: string, text: string) {
      const s = sessions.get(nativeId);
      if (!s) throw new PierError('session_not_found', 'Not found', 404);
      s.received.push(text);
      s.updatedAt = new Date().toISOString();
      s.messages.push({ id: `u-${randomUUID().slice(0, 8)}`, role: 'user', text, at: s.updatedAt });
      return { nativeId, turnId: 'turn-' + randomUUID().slice(0, 8) };
    },
    async create(dir: string, text: string) {
      const nativeId = addSession(text.slice(0, 32));
      const rec = sessions.get(nativeId)!;
      rec.cwd = dir;
      rec.received.push(text);
      observer?.({ nativeId, scope: 'session' });
      return { nativeId, turnId: 'turn-create' };
    },
    async observe(cb) {
      observer = cb;
      return () => {
        observer = undefined;
      };
    },
  };

  return { adapter, sessions, addSession };
}

test('handover HTTP + MCP + CLI + 409 coordinator_handed_over dispatch guardrail', async () => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-handover-e2e-'));
  const mock = createSimpleAdapter(stateDir);
  const oldNative = mock.addSession('Primary Coordinator', 'old-coord');
  const newNative = mock.addSession('Backup Coordinator', 'new-coord');
  const childNative = mock.addSession('Feature Worker', 'child-worker');

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    plugins: [createMattersPlugin({ coalesceMs: 20 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const token = journal.token;
  const api = new PierClient({ baseUrl, token });
  const matters = new MattersClient(api);

  try {
    const listedSessions = (await service.list()).sessions;
    const realOldId = listedSessions.find((s) => s.nativeId === oldNative)!.id;
    const realNewId = listedSessions.find((s) => s.nativeId === newNative)!.id;
    const realChildId = listedSessions.find((s) => s.nativeId === childNative)!.id;
    const cliEnv = {
      ...process.env,
      HOME: stateDir,
      PIER_PORT: new URL(baseUrl).port,
      PIER_STATE_DIR: stateDir,
      PIER_SESSION_ID: realOldId,
    };
    await execFileAsync(
      process.execPath,
      [cliEntry, 'plugin', 'add', fileURLToPath(new URL('../plugins/matters/', import.meta.url))],
      { env: cliEnv },
    );

    const matter = await matters.createMatter({ title: 'API Handover E2E', summary: 'Ship v2' });
    await matters.assignSessionMatter(matter.id, {
      sessionId: realOldId,
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    const del = await matters.createDelegation({
      matterId: matter.id,
      supervisorSessionId: realOldId,
      childSessionId: realChildId,
      goal: 'Complete API endpoint',
    });

    // Strict schema rejects unknown properties with 400.
    await assert.rejects(
      () =>
        api.requestJson(`/api/matters/${matter.id}/handover`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ toSessionId: realNewId, extraField: true }),
        }),
      (err: unknown) => err instanceof Error && 'status' in err && err.status === 400,
    );

    // Execute handover via MCP tool `matter_handover`.
    const tools = await api.pluginAgentTools('read-write');
    assert.ok(tools.some((t) => t.name === 'matter_handover'));
    const mcpResult = (await api.callPluginAgentTool(
      'matter_handover',
      {
        matterId: matter.id,
        toSessionId: realNewId,
        note: 'Switching while primary lead recovers',
        askBrief: true,
      },
      'read-write',
    )) as {
      toSessionId: string;
      demotedCoordinatorIds: string[];
      transferredDelegations: Array<{ id: string; supervisorSessionId: string }>;
      notifications: Array<{ sessionId: string; role: string; status: string }>;
    };
    assert.equal(mcpResult.toSessionId, realNewId);
    assert.deepEqual(mcpResult.demotedCoordinatorIds, [realOldId]);
    assert.equal(mcpResult.transferredDelegations.length, 1);
    assert.equal(mcpResult.transferredDelegations[0].id, del.id);
    assert.equal(mcpResult.transferredDelegations[0].supervisorSessionId, realNewId);
    assert.equal(mcpResult.notifications.filter((n) => n.status === 'sent').length, 2);

    // Verify outgoing lead received stop notice with askBrief reminder and incoming lead got card.
    const oldReceived = mock.sessions.get(oldNative)!.received.join('\n');
    const newReceived = mock.sessions.get(newNative)!.received.join('\n');
    assert.match(oldReceived, /已交接给/);
    assert.match(oldReceived, /共享记忆/);
    assert.match(newReceived, /<pier-matter-handover>/);
    assert.match(newReceived, /Complete API endpoint/);

    // Guardrail 1: demoted old lead calling dispatch with supervisorSessionId gets 409 coordinator_handed_over.
    await assert.rejects(
      () =>
        matters.dispatchMatterSession({
          matterId: matter.id,
          supervisorSessionId: realOldId,
          agent: 'codex',
          cwd: stateDir,
          text: 'Duplicate work',
          goal: 'Duplicate work',
        }),
      (err: unknown) => {
        assert.ok(err instanceof Error && 'status' in err && 'code' in err);
        assert.equal((err as { status: number }).status, 409);
        assert.equal((err as { code: string }).code, 'coordinator_handed_over');
        assert.match(err.message, new RegExp(realNewId.replace(/\./g, '\\.')));
        return true;
      },
    );

    // Guardrail 2: demoted old lead calling dispatch with delegate=false + callerSessionId also blocked with 409.
    await assert.rejects(
      () =>
        matters.dispatchMatterSession({
          matterId: matter.id,
          callerSessionId: realOldId,
          delegate: false,
          agent: 'codex',
          cwd: stateDir,
          text: 'Sneak dispatch',
          goal: 'Sneak dispatch',
        }),
      (err: unknown) =>
        Boolean(
          err &&
          typeof err === 'object' &&
          (err as { code?: string }).code === 'coordinator_handed_over',
        ),
    );

    // New lead dispatches normally.
    const okDispatch = await matters.dispatchMatterSession({
      matterId: matter.id,
      supervisorSessionId: realNewId,
      agent: 'codex',
      cwd: stateDir,
      text: 'Legitimate new task',
      goal: 'Legitimate new task',
    });
    assert.ok(okDispatch.receipt.sessionId);

    // CLI: `pier matter dispatch` with demoted PIER_SESSION_ID is rejected by 409 guardrail.
    await assert.rejects(
      () =>
        execFileAsync(
          process.execPath,
          [
            cliEntry,
            'matter',
            'dispatch',
            matter.id,
            '--goal',
            'Stale CLI dispatch',
            '--agent',
            'codex',
            '--cwd',
            stateDir,
          ],
          { env: cliEnv },
        ),
      (err: unknown) => {
        const stderr = String((err as { stderr?: string }).stderr ?? '');
        const msg = String((err as Error).message ?? '');
        return /coordinator_handed_over|不再是该事项主控/.test(stderr + msg);
      },
    );

    // CLI: `pier matter handover` hands back from realNewId to realOldId cleanly with --no-notify.
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        cliEntry,
        'matter',
        'handover',
        matter.id,
        '--to',
        realOldId,
        '--from',
        realNewId,
        '--note',
        'Primary lead restored',
        '--no-notify',
      ],
      { env: cliEnv },
    );
    const cliResult = JSON.parse(stdout) as {
      toSessionId: string;
      demotedCoordinatorIds: string[];
      notifications: unknown[];
    };
    assert.equal(cliResult.toSessionId, realOldId);
    assert.deepEqual(cliResult.demotedCoordinatorIds, [realNewId]);
    assert.deepEqual(cliResult.notifications, []);
  } finally {
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('handover web UI: drawer modal works across desktop/mobile light/dark with zero overflow', async (t) => {
  const stateDir = await mkdtemp(join(tmpdir(), 'pier-handover-web-'));
  const mock = createSimpleAdapter(stateDir);
  const oldNative = mock.addSession('Primary Lead Session', 'web-lead-old');
  const proxyNative = mock.addSession('Proxy Backup Lead', 'web-lead-proxy');
  const child1Native = mock.addSession('API Cache Track', 'web-child-1');
  const child2Native = mock.addSession('Sidebar Polish Track', 'web-child-2');

  const service = new PierService([{ adapter: mock.adapter, source: stateDir }], () => true);
  const journal = new SendJournal(stateDir);
  const app = buildServer({
    service,
    journal,
    webRoot: webDistDir,
    plugins: [createMattersPlugin({ coalesceMs: 30 })],
  });
  const baseUrl = await app.listen({ host: '127.0.0.1', port: 0 });
  const api = new PierClient({ baseUrl, token: journal.token });
  const matters = new MattersClient(api);
  const browser = await chromium.launch({
    executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE,
  });

  t.after(async () => {
    await browser.close();
    await app.close();
    journal.close();
    await rm(stateDir, { recursive: true, force: true });
  });

  const listed = (await service.list()).sessions;
  const oldId = listed.find((s) => s.nativeId === oldNative)!.id;
  const proxyId = listed.find((s) => s.nativeId === proxyNative)!.id;
  const child1Id = listed.find((s) => s.nativeId === child1Native)!.id;
  const child2Id = listed.find((s) => s.nativeId === child2Native)!.id;

  const matter = await matters.createMatter({
    title: 'Release v2.0 Coordination',
    summary: 'Parallel API & UI release',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: oldId,
    role: 'coordinator',
    contextMode: 'collaborate',
  });
  await matters.assignSessionMatter(matter.id, {
    sessionId: proxyId,
    role: 'member',
    contextMode: 'collaborate',
  });
  const del1 = await matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: oldId,
    childSessionId: child1Id,
    goal: 'Finish API caching layer',
  });
  await matters.updateDelegation(del1.id, { status: 'reviewing' });
  await matters.createDelegation({
    matterId: matter.id,
    supervisorSessionId: oldId,
    childSessionId: child2Id,
    goal: 'Polish mobile drawer layout',
  });

  const evidenceDir = process.env.HANDOVER_EVIDENCE_DIR;
  if (evidenceDir) await mkdir(evidenceDir, { recursive: true });

  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];

  async function inspectQuadrant(
    name: string,
    viewport: { width: number; height: number },
    theme: 'light' | 'dark',
    submit: boolean,
  ) {
    const context = await browser.newContext({ viewport, colorScheme: theme });
    const page = await context.newPage();
    const notFoundUrls: string[] = [];
    page.on('response', (res) => {
      if (res.status() === 404) notFoundUrls.push(new URL(res.url()).pathname);
    });
    page.on('console', (msg) => {
      if (msg.type() === 'error') {
        const text = msg.text();
        // Ignore expected optional favicon/icon 404 probes in minimal test servers.
        if (text.includes('status of 404')) return;
        consoleErrors.push(`[${name}] ${text}`);
      }
    });
    page.on('pageerror', (err) => pageErrors.push(`[${name}] ${err.message}`));

    await page.addInitScript((mode) => {
      try {
        window.localStorage.setItem('ai-pier.theme', mode);
      } catch {
        // ignore
      }
    }, theme);

    await page.goto(`${baseUrl}/#token=${encodeURIComponent(journal.token)}`);
    await page.locator(`html[data-theme="${theme}"]`).waitFor({ timeout: 10_000 });
    if (viewport.width < 768) {
      await openMobileSessionList(page);
    }

    await page.waitForSelector('[data-testid="matter-focus-head"]', { timeout: 10_000 });
    await page.locator('[data-testid="matter-focus-head"] .matter-focus-title').click();

    await page.waitForSelector('[data-testid="matter-drawer"]', { timeout: 10_000 });
    await page.getByTestId('matter-handover-open').click();
    await page.waitForSelector('[data-testid="matter-handover-modal"]', { timeout: 10_000 });

    const transferText = await page.getByTestId('matter-handover-transfer-summary').textContent();
    assert.match(transferText ?? '', /2/);

    await page.getByTestId('matter-handover-search').fill('Proxy');
    await page.getByTestId(`matter-handover-option-${proxyId}`).click();
    await page
      .getByTestId('matter-handover-note')
      .fill('Primary lead hit quota; please review API cache.');

    const overflow = await page.evaluate(() => {
      const dialog = document.querySelector(
        '[data-testid="matter-handover-modal"]',
      ) as HTMLElement | null;
      return {
        docOverflow: document.documentElement.scrollWidth - window.innerWidth,
        dialogOverflow: dialog ? dialog.scrollWidth - dialog.clientWidth : -1,
      };
    });
    assert.ok(
      overflow.docOverflow <= 1,
      `[${name}] document horizontal overflow: ${overflow.docOverflow}px`,
    );
    assert.ok(
      overflow.dialogOverflow <= 1,
      `[${name}] dialog horizontal overflow: ${overflow.dialogOverflow}px`,
    );

    if (evidenceDir) {
      await page.screenshot({ path: join(evidenceDir, `handover-${name}.png`) });
    }

    if (submit) {
      await page.getByTestId('matter-handover-submit').click();
      await page.waitForSelector('[data-testid="matter-bind-notice"]', { timeout: 10_000 });
      const noticeText = await page.getByTestId('matter-bind-notice').textContent();
      assert.match(noticeText ?? '', /2/);
    }
    const unexpected404s = notFoundUrls.filter((p) => p.startsWith('/api/matters'));
    assert.deepEqual(unexpected404s, [], `[${name}] unexpected /api/matters 404s`);
    await context.close();
  }

  await inspectQuadrant('desktop-light', { width: 1440, height: 900 }, 'light', false);
  await inspectQuadrant('desktop-dark', { width: 1440, height: 900 }, 'dark', false);
  await inspectQuadrant('mobile-light', { width: 390, height: 844 }, 'light', false);
  await inspectQuadrant('mobile-dark', { width: 390, height: 844 }, 'dark', true);

  assert.deepEqual(consoleErrors, []);
  assert.deepEqual(pageErrors, []);

  // Confirm backend state reflects atomic handover submitted via Web modal.
  const detail = await matters.getMatter(matter.id);
  assert.equal(detail.members.find((m) => m.sessionId === proxyId)?.role, 'coordinator');
  assert.equal(detail.members.find((m) => m.sessionId === oldId)?.role, 'member');
  assert.equal(detail.members.find((m) => m.sessionId === oldId)?.workState, 'done');
  assert.ok(detail.delegations.every((d) => d.supervisorSessionId === proxyId));
});
