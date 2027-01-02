import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { makeDirectPluginDb } from './helpers/plugin-db.ts';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PierError, type Adapter, type NativeSession } from '../packages/core/src/index.ts';
import type {
  PierPlugin,
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
} from '../packages/core/src/plugin.ts';
import { createPierHub, createPostgresHubStorage } from '../packages/hub/src/index.ts';
import {
  CronStore,
  PostgresCronStore,
  createCronPlugin,
  type CronStoreLike,
} from '../plugins/cron/src/index.ts';
import {
  MattersStore,
  Grouping,
  PostgresMattersStore,
  createMattersPlugin,
  type MattersStoreLike,
} from '../plugins/matters/src/index.ts';
import {
  UsageStore,
  PostgresUsageStore,
  createUsagePlugin,
  type UsageCallRecord,
  type UsageStoreLike,
} from '../plugins/usage/src/index.ts';

interface PgFixture {
  db: PGlite;
  server: PGLiteSocketServer;
  connectionString: string;
  close(): Promise<void>;
}

async function startEmbeddedPostgres(): Promise<PgFixture> {
  const db = new PGlite();
  await db.waitReady;
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0, maxConnections: 16 });
  await server.start();
  const [host, portRaw] = server.getServerConn().split(':');
  return {
    db,
    server,
    connectionString: `postgres://postgres@${host}:${Number(portRaw)}/postgres`,
    async close() {
      await server.stop();
      await db.close();
    },
  };
}

async function runCronStoreContract(
  factory: () => Promise<{ store: CronStoreLike; reopen: () => Promise<CronStoreLike> }>,
) {
  const { store, reopen } = await factory();
  let storeClosed = false;
  const closeInitial = async () => {
    if (!storeClosed) {
      storeClosed = true;
      await store.close();
    }
  };
  try {
    const nowIso = '2026-01-01T00:00:00.000Z';
    const dueIso = '2025-12-31T23:59:00.000Z';
    const futureIso = '2026-01-01T01:00:00.000Z';

    const job = await store.insertJob({
      name: 'Daily Digest',
      enabled: true,
      kind: 'cron',
      cron: '0 9 * * *',
      runAt: null,
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.s1',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'Give digest',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: 'skip',
      nextRunAt: dueIso,
      ownerId: 'alice',
      nowIso,
    });
    const job2 = await store.insertJob({
      name: 'Bob Job',
      enabled: true,
      kind: 'cron',
      cron: '0 10 * * *',
      runAt: null,
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.s2',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'Bob task',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: 'skip',
      nextRunAt: futureIso,
      ownerId: 'bob',
      nowIso,
    });

    assert.equal(await store.countJobs(), 2);
    assert.equal((await store.listJobs()).length, 2);
    assert.equal((await store.listJobs({ sessionId: 'codex.s1' })).length, 1);
    assert.equal((await store.listDueJobs(nowIso)).length, 1);
    assert.equal((await store.getEarliestScheduledJob())?.id, job.id);

    await store.updateJob(job.id, {
      name: 'Daily Digest v2',
      enabled: true,
      kind: 'cron',
      cron: '0 9 * * *',
      runAt: null,
      timezone: 'UTC',
      targetMode: 'existing-session',
      sessionId: 'codex.s1',
      agent: null,
      cwd: null,
      deviceId: null,
      prompt: 'Give digest v2',
      permissionMode: null,
      maxRuns: null,
      misfirePolicy: 'skip',
      nextRunAt: dueIso,
      nowIso: '2026-01-01T00:05:00.000Z',
    });
    assert.equal((await store.getJob(job.id))?.name, 'Daily Digest v2');
    await store.updateJobRuntimeState(job.id, {
      runCount: 1,
      lastRunAt: '2026-01-01T00:05:00.000Z',
      lastStatus: 'succeeded',
      updatedAt: '2026-01-01T00:05:00.000Z',
    });
    assert.equal((await store.requireJob(job.id)).runCount, 1);

    // Insert 55 runs -> rolling 50-run retention keeps newest 50
    const baseMs = Date.parse(nowIso);
    let lastRunId = '';
    for (let i = 0; i < 55; i++) {
      const inserted = await store.insertRun({
        jobId: job.id,
        trigger: 'schedule',
        status: i === 54 ? 'running' : 'succeeded',
        sessionId: 'codex.s1',
        requestId: randomUUID(),
        startedAt: new Date(baseMs + i * 1000).toISOString(),
        finishedAt: i === 54 ? null : new Date(baseMs + i * 1000 + 500).toISOString(),
        durationMs: i === 54 ? null : 500,
        error: null,
      });
      lastRunId = inserted.id;
    }
    const runs = await store.listRuns(job.id, 100);
    assert.equal(runs.length, 50);
    assert.equal(runs[0].id, lastRunId);
    assert.equal(runs[0].status, 'running');

    // Recover stale running run
    const recovered = await store.recoverStaleRuns('2026-01-02T00:00:00.000Z');
    assert.equal(recovered, 1);
    assert.equal((await store.getRun(lastRunId))?.status, 'failed');

    // Finish a fresh run
    const run2 = await store.insertRun({
      jobId: job.id,
      trigger: 'manual',
      status: 'running',
      sessionId: 'codex.s1',
      requestId: randomUUID(),
      startedAt: '2026-01-03T00:00:00.000Z',
      finishedAt: null,
      durationMs: null,
      error: null,
    });
    await store.finishRun(run2.id, {
      status: 'succeeded',
      sessionId: 'codex.s1',
      finishedAt: '2026-01-03T00:00:02.000Z',
      durationMs: 2000,
      error: null,
    });

    await closeInitial();
    const reopened = await reopen();
    try {
      assert.equal((await reopened.getJob(job.id))?.name, 'Daily Digest v2');
      assert.equal((await reopened.getJob(job2.id))?.ownerId, 'bob');
      const runsAfter = await reopened.listRuns(job.id, 5);
      assert.equal(runsAfter[0].id, run2.id);
      assert.equal(runsAfter[0].status, 'succeeded');
      assert.equal(await reopened.deleteJob(job.id), true);
      assert.equal(await reopened.getJob(job.id), undefined);
    } finally {
      await reopened.close();
    }
  } finally {
    await closeInitial();
  }
}

async function groupingContract(store: MattersStoreLike) {
  await store.updateSettings({ autoGroupEnabled: true });
  const project = await store.createMatter({ title: 'Project' });
  const id = project.id;
  await store.addProjectRoot(id, 'manual', '/manual');
  const wakes = new Map<string, string>();
  const host = {
    notifyWorkspaceChange() {},
    log() {},
    async readSession() {
      return { messages: [] };
    },
    async readSessionConfiguration(sessionId: string) {
      return { session: { id: sessionId, agent: 'future', activity: { state: 'idle' } } };
    },
    async sendSystemMessage(sessionId: string, text: string) {
      wakes.set(sessionId, text);
    },
    async readOperation(requestId: string) {
      return { requestId, state: 'completed', receipt: { sessionId: 'recovered' } };
    },
  } as unknown as PierPluginServerHost;
  const grouping = new Grouping(store, host);
  const begin = async (sessionId: string) => {
    const requestId = randomUUID();
    await store.startIntake(requestId, process.cwd());
    await grouping.created(requestId, sessionId);
    return requestId;
  };
  const joinSession = async (sessionId: string) =>
    grouping.route(await begin(sessionId), { decision: 'join_as_coordinator', matterId: id });
  const pending = randomUUID();
  await store.startIntake(pending, process.cwd());
  const goal = 'Confirmed facts and scope. '.repeat(30).trim();
  await grouping.route(pending, { decision: 'create_matter', title: 'Child', goal, parentId: id });
  assert.equal((await store.listPendingIntakes())[0].pending?.title, 'Child');
  await grouping.recover();
  const child = (await store.getIntake(pending))!;
  assert.equal(child.sessionId, 'recovered');
  assert.equal((await store.requireMatter(child.createdMatterId!)).parentId, id);
  assert.equal(child.createdSummary, goal);
  assert.equal((await store.requireMatter(child.createdMatterId!)).summary, goal);
  assert.equal((await store.getBinding('recovered'))?.summary, goal.slice(0, 500));
  assert.equal((await store.listRootBindingsByRootKey(child.rootKey!))[0].createdByIntake, true);
  assert.equal((await store.listActiveIntakes())[0].canUndo, true);
  const grant = await store.issueMatterGrant(child.createdMatterId!);
  assert.equal(await store.canUndoIntake(child), false);
  await assert.rejects(async () => store.undoIntake(child), { code: 'intake_undo_unsafe' });
  await store.revokeMatterGrant(child.createdMatterId!, grant.grantId);
  assert.equal((await grouping.undo('recovered')).lockedStandalone, true);
  assert.equal(await store.getMatter(child.createdMatterId!), undefined);
  assert.equal(await store.getBinding('recovered'), undefined);
  assert.deepEqual(await store.listProjectRoots(child.createdMatterId!), []);
  for (const initialGoal of [undefined, goal]) {
    const sessionId = initialGoal ? 'direct-goal' : 'direct-empty';
    const created = await grouping.route(await begin(sessionId), {
      decision: 'create_matter',
      title: 'Direct',
      goal: initialGoal,
    });
    assert.equal(created.createdSummary, initialGoal ?? '');
    assert.equal((await store.getIntake(created.requestId))?.createdSummary, initialGoal ?? '');
    assert.equal((await store.requireMatter(created.createdMatterId!)).summary, initialGoal ?? '');
    assert.equal(
      (await store.getBinding(sessionId))?.summary,
      initialGoal?.slice(0, 500) ?? 'Direct',
    );
    assert.equal((await grouping.show(sessionId)).canUndo, true);
    assert.equal(
      (await store.listActiveIntakes()).find((i) => i.requestId === created.requestId)?.canUndo,
      true,
    );
    await grouping.undo(sessionId);
    assert.equal(await store.getMatter(created.createdMatterId!), undefined);
    assert.equal(await store.getBinding(sessionId), undefined);
    assert.deepEqual(await store.listProjectRoots(created.createdMatterId!), []);
  }
  for (const summary of ['Edited scope', '']) {
    const sessionId = summary ? 'edited-summary' : 'cleared-summary';
    const created = await grouping.route(await begin(sessionId), {
      decision: 'create_matter',
      title: 'Summary safety',
      goal,
    });
    await store.updateMatter(created.createdMatterId!, { summary });
    assert.equal((await grouping.show(sessionId)).canUndo, false);
    assert.equal((await store.getIntake(created.requestId))?.manualOverride, true);
    await assert.rejects(async () => store.undoIntake(created), { code: 'intake_undo_unsafe' });
    assert.equal((await store.requireMatter(created.createdMatterId!)).summary, summary);
    await store.deleteMatter(created.createdMatterId!);
  }
  const cardId = await begin('card-goal');
  await grouping.route(cardId, { decision: 'suggest_only', title: 'Card', goal });
  const card = await grouping.apply('card-goal', { decision: 'create_matter' });
  assert.equal(card.createdSummary, goal);
  assert.equal((await store.requireMatter(card.createdMatterId!)).summary, goal);
  assert.equal((await store.getBinding('card-goal'))?.summary, goal.slice(0, 500));
  assert.equal((await grouping.show('card-goal')).canUndo, true);
  assert.ok(
    wakes.get('card-goal')?.includes(`pier matter memory ${card.createdMatterId} --set <key>`),
  );
  assert.match(
    wakes.get('card-goal')!,
    /准备派 plan 盲出方案前，勿将主控个人草案或倾向写入共享记忆/,
  );
  await grouping.undo('card-goal');
  assert.equal(await store.getMatter(card.createdMatterId!), undefined);
  const first = await joinSession('join-1');
  const second = await joinSession('join-2');
  await grouping.undo('join-1');
  assert.equal(
    (await store.listProjectRoots(id)).find((r) => r.rootKey === first.rootKey)?.addedByRequestId,
    second.requestId,
  );
  await grouping.undo('join-2');
  assert.deepEqual(
    (await store.listProjectRoots(id)).map((r) => r.rootKey),
    ['manual'],
  );
  const third = await joinSession('join-3');
  await store.addProjectRoot(id, third.rootKey!, process.cwd());
  await grouping.undo('join-3');
  assert.equal((await store.listProjectRoots(id)).length, 2);
  assert.ok(await store.removeProjectRoot(id, third.rootKey!));
  const override = await joinSession('override');
  await store.assignSession(id, { sessionId: 'override', role: 'coordinator' });
  assert.equal((await store.getIntake(override.requestId))?.manualOverride, true);
  await assert.rejects(async () => store.undoIntake(override), { code: 'intake_undo_unsafe' });
  const unbound = await joinSession('unbound');
  await store.unassignSession('unbound');
  assert.equal((await store.getIntake(unbound.requestId))?.manualOverride, true);
  const old = await joinSession('old');
  const next = await joinSession('next');
  await store.handoverCoordinator(id, { fromSessionId: 'old', toSessionId: 'next' });
  for (const i of [next, old])
    assert.equal((await store.getIntake(i.requestId))?.manualOverride, true);
  const writer = await joinSession('writer');
  await store.upsertMemory(id, { key: 'memo', title: 'Memo', content: 'x', updatedBy: 'writer' });
  assert.equal(await store.canUndoIntake(writer), false);
  const lead = await joinSession('lead-test');
  await store.createDelegation({
    matterId: id,
    supervisorSessionId: 'lead-test',
    childSessionId: 'worker-test',
    goal: 'check',
  });
  assert.equal(await store.canUndoIntake(lead), false);
  const race = await begin('race');
  const other = new Grouping(store, host);
  const decisions = await Promise.allSettled(
    [grouping, other].map((g) => g.route(race, { decision: 'create_matter', title: 'race' })),
  );
  assert.equal(decisions.filter((d) => d.status === 'fulfilled').length, 1);
  assert.equal((await store.listMatters()).filter((m) => m.title === 'race').length, 1);
  await grouping.undo('race');
  await other.close();
  await grouping.close();
  await store.deleteMatter(id);
}

async function runMattersStoreContract(
  factory: () => Promise<{ store: MattersStoreLike; reopen: () => Promise<MattersStoreLike> }>,
) {
  const { store, reopen } = await factory();
  let storeClosed = false;
  const closeInitial = async () => {
    if (!storeClosed) {
      storeClosed = true;
      await store.close();
    }
  };
  try {
    assert.equal((await store.getSettings()).autoWorktreeEnabled, false);
    const work = { agent: 'demo', provider: 'local', model: 'small', effort: 'high' };
    await store.updateSettings({
      dispatchProfiles: { work, plan: { agent: 'temp' } },
      rolePrompts: { work: 'Check', plan: 'Old' },
    });
    const merged = await store.updateSettings({
      dispatchProfiles: { plan: {} },
      rolePrompts: { review: 'Report', plan: '' },
    });
    assert.deepEqual(merged.dispatchProfiles, { work });
    assert.deepEqual(merged.rolePrompts, { work: 'Check', review: 'Report' });

    const archive = await store.createMatter({ title: 'Archive' });
    const task = await store.createDelegation({
      matterId: archive.id,
      goal: 'Check',
      supervisorSessionId: 'sup',
      childSessionId: 'child',
    });
    assert.equal(task.inputRev, 1);
    const requestId = randomUUID();
    await store.upsertDelegationInput(task.id, {
      requestId,
      state: 'dispatching',
      delivery: 'queue',
    });
    const input = {
      requestId,
      state: 'delivered',
      delivery: 'queue',
      turnId: 't',
      queuedId: 'q',
      clientMessageId: 'm',
      textPreview: 'test',
    } as const;
    const updated = await store.transitionDelegation(task.id, {
      expected: task,
      input,
      bumpInputRev: true,
    });
    assert.equal(updated?.inputRev, 2);
    assert.deepEqual(await store.listDelegationInputs(task.id), [input]);
    assert.equal(
      await store.transitionDelegation(task.id, {
        expected: task,
        clearInputs: true,
        status: 'completed',
      }),
      undefined,
    );
    for (const status of [
      'active',
      'reviewing',
      'paused-by-human',
      'needs-human',
      'waiting-approval',
    ] as const) {
      await store.transitionDelegation(task.id, { status });
      await assert.rejects(
        async () => store.updateMatter(archive.id, { status: 'archived', title: 'Changed' }),
        { code: 'matter_has_open_delegations' },
      );
      assert.equal((await store.requireMatter(archive.id)).title, 'Archive');
    }
    await store.transitionDelegation(task.id, { progressOnly: true, consumedInputs: [requestId] });
    assert.deepEqual(await store.listDelegationInputs(task.id), []);
    await store.upsertDelegationInput(task.id, input);
    await store.clearDelegationInputs(task.id);
    assert.deepEqual(await store.listDelegationInputs(task.id), []);
    await store.updateDelegation(task.id, { status: 'cancelled' });
    assert.equal((await store.updateMatter(archive.id, { status: 'archived' })).status, 'archived');
    await store.deleteMatter(archive.id);

    const root = await store.createMatter({
      title: 'Root Initiative',
      summary: 'Top level',
      ownerId: 'alice',
      scopeKey: 'team-alpha',
      sourceGroupKey: 'codex:section:sec_root',
      policy: {
        defaultMaxAutoRounds: 4,
        autoWakeSupervisors: true,
        defaultPermissionMode: 'auto',
      },
    });
    assert.equal(root.sourceGroupKey, 'codex:section:sec_root');
    assert.equal(
      (
        await store.findMatterBySourceGroupKey('codex:section:sec_root', {
          ownerId: 'alice',
          scopeKey: 'team-alpha',
        })
      )?.id,
      root.id,
    );
    assert.equal(
      await store.findMatterBySourceGroupKey('codex:section:sec_root', {
        ownerId: 'bob',
        scopeKey: 'team-alpha',
      }),
      undefined,
    );
    assert.equal(
      await store.findMatterBySourceGroupKey('codex:section:sec_root', {
        ownerId: 'alice',
        scopeKey: 'team-beta',
      }),
      undefined,
    );

    // Concurrent findOrCreateMatterBySourceGroup creates exactly ONE matter for identical scope,
    // while allowing a separate owner/scope to import the same sourceGroupKey independently.
    const concurrentKey = 'local|codex.0123456789abcdef01234567|native|section|race_1';
    const raceResults = await Promise.all([
      store.findOrCreateMatterBySourceGroup({
        title: 'Race Group',
        ownerId: 'alice',
        scopeKey: 'team-alpha',
        sourceGroupKey: concurrentKey,
      }),
      store.findOrCreateMatterBySourceGroup({
        title: 'Race Group',
        ownerId: 'alice',
        scopeKey: 'team-alpha',
        sourceGroupKey: concurrentKey,
      }),
      store.findOrCreateMatterBySourceGroup({
        title: 'Race Group',
        ownerId: 'alice',
        scopeKey: 'team-alpha',
        sourceGroupKey: concurrentKey,
      }),
    ]);
    assert.equal(new Set(raceResults.map((r) => r.matter.id)).size, 1);
    assert.equal(raceResults.filter((r) => r.created).length, 1);

    const otherOwnerMatter = await store.findOrCreateMatterBySourceGroup({
      title: 'Race Group Bob',
      ownerId: 'bob',
      scopeKey: 'team-alpha',
      sourceGroupKey: concurrentKey,
    });
    assert.equal(otherOwnerMatter.created, true);
    assert.notEqual(otherOwnerMatter.matter.id, raceResults[0].matter.id);

    // Atomic anti-stealing assignSessionIfEligible (reassign=false never overwrites; reassign=true validates expectedPreviousMatterId).
    const firstBind = await store.assignSessionIfEligible(root.id, {
      sessionId: 'codex.atomic.s1',
      role: 'member',
      contextMode: 'organize',
      reassign: false,
    });
    assert.equal(firstBind.status, 'assigned');
    const stealAttempt = await store.assignSessionIfEligible(raceResults[0].matter.id, {
      sessionId: 'codex.atomic.s1',
      role: 'member',
      contextMode: 'organize',
      reassign: false,
    });
    assert.equal(stealAttempt.status, 'skipped_conflict');
    assert.equal(stealAttempt.currentMatterId, root.id);
    const staleReassign = await store.assignSessionIfEligible(raceResults[0].matter.id, {
      sessionId: 'codex.atomic.s1',
      role: 'member',
      contextMode: 'organize',
      reassign: true,
      expectedPreviousMatterId: otherOwnerMatter.matter.id,
    });
    assert.equal(staleReassign.status, 'skipped_conflict');
    const validReassign = await store.assignSessionIfEligible(raceResults[0].matter.id, {
      sessionId: 'codex.atomic.s1',
      role: 'member',
      contextMode: 'organize',
      reassign: true,
      expectedPreviousMatterId: root.id,
    });
    assert.equal(validReassign.status, 'assigned');
    assert.equal(validReassign.binding?.matterId, raceResults[0].matter.id);

    // Atomic habit-learning lock claim, conflict rejection, running transition, and reopen persistence.
    const hlOp1 = randomUUID();
    const hlOp2 = randomUUID();
    const [claim1, claim2] = await Promise.all([
      store.claimHabitLearning(root.id, {
        operationId: hlOp1,
        nowIso: '2026-01-01T00:00:00.000Z',
        staleStartingMs: 60_000,
      }),
      store.claimHabitLearning(root.id, {
        operationId: hlOp2,
        nowIso: '2026-01-01T00:00:00.000Z',
        staleStartingMs: 60_000,
      }),
    ]);
    assert.equal([claim1, claim2].filter((c) => c.acquired).length, 1);
    const winnerOp = claim1.acquired ? hlOp1 : hlOp2;
    const wrongOpMark = await store.markHabitLearningRunning(
      root.id,
      randomUUID(),
      'codex.hl.wrong',
      '2026-01-01T00:00:04.000Z',
    );
    assert.equal(wrongOpMark, false);
    const markedRunning = await store.markHabitLearningRunning(
      root.id,
      winnerOp,
      'codex.hl.coord1',
      '2026-01-01T00:00:05.000Z',
    );
    assert.equal(markedRunning, true);
    // Calling markHabitLearningRunning a second time once already 'running' must return false.
    const duplicateMark = await store.markHabitLearningRunning(
      root.id,
      winnerOp,
      'codex.hl.coord2',
      '2026-01-01T00:00:06.000Z',
    );
    assert.equal(duplicateMark, false);
    const foundBySession = await store.findHabitLearningBySessionId('codex.hl.coord1');
    assert.equal(foundBySession?.matterId, root.id);
    assert.equal(foundBySession?.status, 'running');
    await store.deleteMatter(raceResults[0].matter.id);
    await store.deleteMatter(otherOwnerMatter.matter.id);
    const child = await store.createMatter({
      title: 'Child Workstream',
      parentId: root.id,
      ownerId: 'alice',
    });

    const ancestors = await store.ancestorChain(child.id);
    assert.deepEqual(
      ancestors.map((a) => a.id),
      [root.id],
    );
    const subtree = await store.subtreeIds(root.id);
    assert.equal(subtree.has(root.id), true);
    assert.equal(subtree.has(child.id), true);

    await assert.rejects(
      async () => await store.updateMatter(root.id, { parentId: child.id }),
      /子事项|循环/,
    );

    await store.upsertMemory(root.id, {
      key: 'arch',
      title: 'Architecture',
      content: 'Root rules',
    });
    await store.upsertMemory(child.id, { key: 'local', title: 'Local', content: 'Child notes' });
    const eff = await store.effectiveMemory(child.id);
    assert.equal(eff.ancestors.length, 1);
    assert.equal(eff.ancestors[0].entries[0].key, 'arch');
    assert.equal(eff.own[0].key, 'local');

    await store.assignSession(child.id, {
      sessionId: 'codex.lead',
      role: 'coordinator',
      contextMode: 'collaborate',
    });
    await store.assignSession(child.id, {
      sessionId: 'codex.worker',
      role: 'member',
      contextMode: 'collaborate',
    });
    await store.updateSessionIndex('codex.worker', {
      summary: 'Implemented PG store',
      tags: ['pg', 'phase2'],
      workState: 'active',
      indexedSessionUpdatedAt: '2026-01-01T00:00:00.000Z',
    });
    await store.recordSessionReply('codex.lead', '2026-01-01T00:05:00.000Z', 'Looks good!');
    await store.markSessionIntroduced('codex.worker', `${child.id}:member`, randomUUID());
    const intro = await store.getIntroductionState('codex.worker');
    assert.equal(intro.signature, `${child.id}:member`);

    const dispatch = {
      dispatchMode: 'review',
      targetDelegationId: randomUUID(),
      cwd: '/copies/task/sub',
      deviceId: 'device-test',
      worktreeManaged: true,
      worktreePath: '/copies/task',
      worktreeBranch: 'pier/task',
      worktreeRepoRoot: '/original',
      worktreeBaseBranch: 'refs/heads/main',
      worktreeBaseCommit: 'a'.repeat(40),
    } as const;
    const del = await store.createDelegation({
      ...dispatch,
      matterId: child.id,
      supervisorSessionId: 'codex.lead',
      childSessionId: 'codex.worker',
      goal: 'Ship PG storage',
    });
    assert.equal(await store.hasOpenChildDelegations('codex.lead'), true);
    await assert.rejects(
      async () =>
        await store.createDelegation({
          matterId: child.id,
          supervisorSessionId: 'codex.worker',
          childSessionId: 'codex.lead',
          goal: 'Cycle',
        }),
      /循环/,
    );
    const updatedDel = await store.transitionDelegation(del.id, {
      status: 'reviewing',
      lastSummary: 'Ready for review',
      autoRounds: 1,
    });
    assert.equal(updatedDel?.autoRounds, 1);

    // Symmetric escalation revision (including concurrent escalations) + claim/release/complete contract across SQLite & PostgreSQL
    const [escA, escB] = await Promise.all([
      store.transitionDelegation(del.id, {
        status: 'needs-human',
        bumpEscalationRevision: true,
        escalation: {
          reason: 'Approve rollout A?',
          options: ['Proceed', 'Hold'],
          raisedBy: 'codex.lead',
          raisedAt: '2026-01-01T00:06:00.000Z',
        },
      }),
      store.transitionDelegation(del.id, {
        status: 'needs-human',
        bumpEscalationRevision: true,
        escalation: {
          reason: 'Approve rollout B?',
          options: ['Proceed', 'Hold'],
          raisedBy: 'codex.lead',
          raisedAt: '2026-01-01T00:06:01.000Z',
        },
      }),
    ]);
    const escRevs = [escA?.escalationRevision ?? 0, escB?.escalationRevision ?? 0].sort(
      (a, b) => a - b,
    );
    assert.deepEqual(escRevs, [1, 2], 'concurrent escalations must allocate distinct revisions');
    await assert.rejects(
      async () =>
        await store.claimEscalationResolution(del.id, {
          escalationRevision: 1,
          optionIndex: 0,
          target: 'child',
          requestId: randomUUID(),
        }),
      /升级版本已变更/,
    );
    const req1 = randomUUID();
    const snapshot = await store.requireDelegation(del.id);
    const firstClaim = await store.claimEscalationResolution(del.id, {
      escalationRevision: 2,
      optionIndex: 0,
      target: 'child',
      requestId: req1,
    });
    assert.equal(firstClaim.kind, 'claimed');
    for (const status of ['paused-by-human', 'active'] as const) {
      await assert.rejects(
        async () => store.transitionDelegation(del.id, { expected: snapshot, status }),
        {
          code: 'escalation_resolve_in_progress',
          status: 409,
        },
      );
      assert.equal((await store.requireDelegation(del.id)).pendingEscalationClaim?.requestId, req1);
    }
    assert.equal(firstClaim.optionText, 'Proceed');
    const dupClaim = await store.claimEscalationResolution(del.id, {
      escalationRevision: 2,
      optionIndex: 1,
      target: 'child',
      requestId: randomUUID(),
    });
    assert.equal(dupClaim.kind, 'existing_claim');
    assert.equal(dupClaim.claim.requestId, req1);
    await store.releaseEscalationClaim(del.id, 2, req1, 'child', { optionIndex: 0 });
    const req2 = randomUUID();
    const secondClaim = await store.claimEscalationResolution(del.id, {
      escalationRevision: 2,
      optionIndex: 1,
      target: 'supervisor',
      requestId: req2,
    });
    assert.equal(secondClaim.kind, 'claimed');
    const settled = await store.completeEscalationResolution(del.id, {
      escalationRevision: 2,
      requestId: req2,
      target: 'supervisor',
      optionIndex: 1,
      optionText: 'Hold',
    });
    assert.equal(settled.settled, true);
    assert.equal(settled.delegation.status, 'active');
    assert.equal(settled.delegation.escalation?.resolvedRequestId, req2);
    const replayClaim = await store.claimEscalationResolution(del.id, {
      escalationRevision: 2,
      optionIndex: 1,
      target: 'supervisor',
      requestId: req2,
    });
    assert.equal(replayClaim.kind, 'already_resolved');

    // Custom free-text decision for a bare needs-human row without escalation options (SQLite + PostgreSQL parity)
    const customDel = await store.createDelegation({
      matterId: root.id,
      supervisorSessionId: 'codex.lead.custom',
      childSessionId: 'codex.worker.custom',
      goal: 'Bare needs-human stop without options',
    });
    await store.transitionDelegation(customDel.id, {
      status: 'needs-human',
      lastSummary: 'auto rounds exhausted',
    });
    const customReq = randomUUID();
    const customText = '按建议先补回归测试再继续托管';
    const customClaim = await store.claimEscalationResolution(customDel.id, {
      escalationRevision: 0,
      customText,
      target: 'child',
      requestId: customReq,
    });
    assert.equal(customClaim.kind, 'claimed');
    assert.equal(customClaim.optionText, customText);
    assert.deepEqual((await store.getDelegation(customDel.id))?.pendingEscalationClaim, {
      requestId: customReq,
      escalationRevision: 0,
      target: 'child',
      customText,
    });
    const customReconcile = await store.claimEscalationResolution(customDel.id, {
      escalationRevision: 0,
      customText: 'another text',
      target: 'supervisor',
      requestId: randomUUID(),
    });
    assert.equal(customReconcile.kind, 'existing_claim');
    if (customReconcile.kind === 'existing_claim') {
      assert.equal(customReconcile.claim.requestId, customReq);
      assert.equal(customReconcile.claim.customText, customText);
    }
    await store.releaseEscalationClaim(customDel.id, 0, customReq, 'child', { customText });
    const customReclaim = await store.claimEscalationResolution(customDel.id, {
      escalationRevision: 0,
      customText,
      target: 'child',
      requestId: customReq,
    });
    assert.equal(customReclaim.kind, 'claimed');
    const customSettled = await store.completeEscalationResolution(customDel.id, {
      escalationRevision: 0,
      requestId: customReq,
      target: 'child',
      customText,
      optionText: customText,
    });
    assert.equal(customSettled.settled, true);
    assert.equal(customSettled.delegation.status, 'active');
    assert.equal(customSettled.delegation.escalation?.resolution, customText);
    assert.equal(customSettled.delegation.escalation?.resolvedOptionIndex, undefined);
    const customReplay = await store.claimEscalationResolution(customDel.id, {
      escalationRevision: 0,
      customText,
      target: 'child',
      requestId: customReq,
    });
    assert.equal(customReplay.kind, 'already_resolved');

    // Decision validation parity on a fresh bare needs-human row
    const invalidDel = await store.createDelegation({
      matterId: root.id,
      supervisorSessionId: 'codex.lead.invalid',
      childSessionId: 'codex.worker.invalid',
      goal: 'Validation',
    });
    await store.transitionDelegation(invalidDel.id, { status: 'needs-human' });
    await assert.rejects(
      async () =>
        await store.claimEscalationResolution(invalidDel.id, {
          escalationRevision: 0,
          optionIndex: 0,
          customText: 'both',
          target: 'child',
          requestId: randomUUID(),
        }),
      /只能二选一/,
    );
    await assert.rejects(
      async () =>
        await store.claimEscalationResolution(invalidDel.id, {
          escalationRevision: 0,
          customText: '   ',
          target: 'child',
          requestId: randomUUID(),
        }),
      /自定义拍板意见不能为空/,
    );

    const grant = await store.issueMatterGrant(root.id, {
      mode: 'read-only',
      ttlSeconds: 3600,
      subject: 'auditor',
      issuedBy: 'alice',
    });
    assert.equal((await store.resolveMatterGrant(grant.token))?.grantId, grant.grantId);
    assert.equal((await store.listMatterGrants(root.id)).length, 1);

    const snap = await store.workspaceSnapshot();
    assert.equal(snap.matters.length, 2);
    assert.equal(snap.memoryCounts[root.id], 1);

    await closeInitial();
    const reopened = await reopen();
    try {
      assert.deepEqual(await reopened.getSettings(), merged);
      const restored = await reopened.requireDelegation(del.id);
      assert.deepEqual(restored, { ...restored, ...dispatch });
      await reopened.markWorktreeCleaned(del.id);
      assert.equal((await reopened.requireDelegation(del.id)).worktreeManaged, false);
      assert.equal((await reopened.getMatter(root.id))?.scopeKey, 'team-alpha');
      assert.equal((await reopened.getMatter(root.id))?.sourceGroupKey, 'codex:section:sec_root');
      assert.equal(
        (
          await reopened.findMatterBySourceGroupKey('codex:section:sec_root', {
            ownerId: 'alice',
            scopeKey: 'team-alpha',
          })
        )?.id,
        root.id,
      );
      const persistedHl = await reopened.getHabitLearningState(root.id);
      assert.equal(persistedHl?.status, 'running');
      assert.equal(persistedHl?.sessionId, 'codex.hl.coord1');
      assert.equal((await reopened.resolveMatterGrant(grant.token))?.grantId, grant.grantId);
      assert.equal(await reopened.revokeMatterGrant(root.id, grant.grantId), true);
      assert.equal(await reopened.resolveMatterGrant(grant.token), undefined);

      const unassign = await reopened.unassignSessionWithDetails('codex.worker', {
        cancelDelegations: true,
      });
      assert.equal(unassign.unbound, true);
      assert.equal(unassign.cancelledDelegations.length, 1);
      assert.equal(unassign.cancelledDelegations[0].status, 'cancelled');

      assert.equal(await reopened.removeMemory(child.id, 'local'), true);
      assert.equal(await reopened.deleteMatter(root.id), true);
      assert.equal(await reopened.getMatter(root.id), undefined);
      // ON DELETE SET NULL promotes direct children to root matters cleanly
      assert.equal((await reopened.getMatter(child.id))?.parentId, null);
      await groupingContract(reopened);
    } finally {
      await reopened.close();
    }
  } finally {
    await closeInitial();
  }
}

async function runUsageStoreContract(
  factory: () => Promise<{ store: UsageStoreLike; reopen: () => Promise<UsageStoreLike> }>,
) {
  const { store, reopen } = await factory();
  let storeClosed = false;
  const closeInitial = async () => {
    if (!storeClosed) {
      storeClosed = true;
      await store.close();
    }
  };
  try {
    const nowMs = Date.UTC(2026, 2, 15, 14, 30, 0);
    const epoch1 = await store.getEpoch();
    assert.ok(epoch1.length >= 8);

    await store.saveWatermark({
      filePath: '/tmp/claude/s1.jsonl',
      runtime: 'claude',
      rootDir: '/tmp/claude',
      inode: '12345',
      byteOffset: 1024,
      fileSize: 1024,
      mtimeMs: nowMs,
      parserStateJson: '{"line":10}',
      updatedAt: new Date(nowMs).toISOString(),
    });
    assert.equal((await store.getWatermark('/tmp/claude/s1.jsonl'))?.byteOffset, 1024);

    const calls: UsageCallRecord[] = [
      {
        callKey: 'c-1',
        tsMs: nowMs - 2 * 3_600_000,
        runtime: 'claude',
        channelId: 'native',
        channelKind: 'direct',
        rawModel: 'claude-sonnet-4-20250514',
        canonicalModel: 'claude-sonnet-4',
        deviceId: 'hub-1',
        sessionId: 'claude.main',
        parentSessionId: null,
        projectKey: 'repo-a',
        inputTokens: 1000,
        outputTokens: 500,
        cacheReadTokens: 200,
        cacheWriteTokens: 100,
        cacheWrite1hTokens: 50,
        reasoningTokens: 80,
        totalTokens: 1800,
        accuracy: 'exact',
        sourceFile: '/tmp/claude/s1.jsonl',
        sourceKind: 'claude_jsonl',
      },
      {
        callKey: 'c-2',
        tsMs: nowMs - 3_600_000,
        runtime: 'claude',
        channelId: 'provider:gw',
        channelKind: 'provider_custom',
        wireApi: 'anthropic',
        endpointHost: 'gw.example.com',
        rawModel: 'claude-sonnet-4-20250514',
        canonicalModel: 'claude-sonnet-4',
        deviceId: 'hub-1',
        sessionId: 'claude.sub1',
        parentSessionId: 'claude.main',
        projectKey: 'repo-a',
        inputTokens: 400,
        outputTokens: 200,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: null,
        reasoningTokens: null,
        totalTokens: 600,
        accuracy: 'estimated',
        sourceFile: '/tmp/claude/s1.jsonl',
        sourceKind: 'claude_jsonl',
      },
      {
        callKey: 'c-3',
        tsMs: nowMs - 24 * 3_600_000,
        runtime: 'codex',
        channelId: 'native',
        channelKind: 'direct',
        rawModel: 'gpt-5',
        canonicalModel: 'gpt-5',
        deviceId: 'remote-1',
        sessionId: 'device.remote-1.codex.other',
        parentSessionId: null,
        projectKey: 'repo-b',
        inputTokens: 2000,
        outputTokens: 1000,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        cacheWrite1hTokens: null,
        reasoningTokens: 300,
        totalTokens: 3000,
        accuracy: 'exact',
        sourceKind: 'remote_sync',
      },
    ];
    assert.equal(await store.upsertCalls(calls), 3);

    assert.equal(
      await store.upsertCalls([{ ...calls[0], outputTokens: 700, totalTokens: 2000 }]),
      1,
    );
    assert.equal(
      await store.upsertCalls([{ ...calls[0], outputTokens: 700, totalTokens: 2000 }]),
      0,
    );

    const delta1 = await store.queryDelta({ sinceCursor: 0, limit: 2 });
    assert.equal(delta1.calls.length, 2);
    assert.equal(delta1.hasMore, true);
    const delta2 = await store.queryDelta({ sinceCursor: delta1.nextCursor, limit: 10 });
    assert.equal(delta2.calls.length, 1);
    assert.equal(delta2.hasMore, false);

    await store.upsertDeviceSyncState({
      deviceId: 'remote-1',
      deviceName: 'Remote Devbox',
      role: 'node',
      isLocal: false,
      ownerId: 'alice',
      platform: 'linux/x64',
      lastCursor: 10,
      nodeEpoch: 'ep-1',
      lastSyncAt: new Date(nowMs).toISOString(),
      lastSuccessAt: new Date(nowMs).toISOString(),
      lastSeenAt: new Date(nowMs).toISOString(),
      lastSyncDurationMs: 42.5,
      callsSyncedTotal: 1,
      filesTracked: 1,
      runtimesScanned: ['codex'],
      lastError: null,
      lastErrorCode: null,
      status: 'synced',
    });
    assert.equal((await store.getDeviceSyncState('remote-1'))?.ownerId, 'alice');
    const totalsAdmin = await store.queryDevice30dTotals({ nowMs });
    assert.equal(totalsAdmin.get('hub-1')?.totalTokens, 2600);
    assert.equal(totalsAdmin.get('remote-1')?.totalTokens, 3000);
    const totalsTenant = await store.queryDevice30dTotals({
      nowMs,
      visibleSessionIds: ['claude.main'],
    });
    assert.equal(totalsTenant.get('hub-1')?.totalTokens, 2600);
    assert.equal(totalsTenant.has('remote-1'), false);

    const sumAdmin = await store.querySummary({ range: '30d', groupBy: 'runtime' }, { nowMs });
    assert.equal(sumAdmin.totals.totalTokens, 5600);
    assert.equal(sumAdmin.totals.callCount, 3);
    assert.equal(sumAdmin.groups.length, 2);

    const sumTenant = await store.querySummary(
      { range: '30d', groupBy: 'channel' },
      { nowMs, visibleSessionIds: ['claude.main'] },
    );
    assert.equal(sumTenant.totals.totalTokens, 2600);
    assert.equal(sumTenant.totals.callCount, 2);

    const ts = await store.queryTimeseries(
      { range: '7d', granularity: 'day', splitBy: 'runtime', includeHeatmap: true },
      { nowMs },
    );
    assert.ok(ts.buckets.length >= 2);
    assert.equal(ts.heatmap?.length, 371);

    const sessWithSub = await store.querySession('claude.main', { includeSubagents: true });
    assert.equal(sessWithSub.totals.totalTokens, 2600);
    assert.equal(sessWithSub.subagentCount, 1);
    assert.equal(sessWithSub.subagentTotals.totalTokens, 600);
    const sessNoSub = await store.querySession('claude.main', { includeSubagents: false });
    assert.equal(sessNoSub.totals.totalTokens, 2000);

    const sessList = await store.querySessions({ range: '30d' }, { nowMs });
    assert.equal(sessList.sessions.length, 2);
    const channels = await store.queryChannels({ nowMs });
    assert.equal(channels.channels.length, 2);
    const exported = await store.queryCallsForExport({ range: '30d' }, { nowMs }, 10);
    assert.equal(exported.length, 3);

    await closeInitial();
    const reopened = await reopen();
    try {
      assert.equal(await reopened.getEpoch(), epoch1);
      assert.equal(
        (await reopened.querySummary({ range: '30d' }, { nowMs })).totals.totalTokens,
        5600,
      );

      const deleted = await reopened.deleteCallsBySourceFile('/tmp/claude/s1.jsonl');
      assert.equal(deleted, 2);
      assert.notEqual(await reopened.getEpoch(), epoch1);
      assert.equal(
        (await reopened.querySummary({ range: '30d' }, { nowMs })).totals.totalTokens,
        3000,
      );

      assert.equal(await reopened.pruneDeviceCallsExcept('remote-1', new Set()), 1);
      assert.equal(
        (await reopened.querySummary({ range: '30d' }, { nowMs })).totals.totalTokens,
        0,
      );
    } finally {
      await reopened.close();
    }
  } finally {
    await closeInitial();
  }
}

test('PostgreSQL v13 upgrades legacy intake summaries once and preserves NULL undo safety', async (t) => {
  const pg = new PGlite();
  t.after(() => pg.close());
  const db = makeDirectPluginDb(pg, 'pier_intake_legacy');
  const host = { notifyWorkspaceChange() {} } as unknown as PierPluginServerHost;
  const original = new PostgresMattersStore(db);
  await original.init();
  const grouping = new Grouping(original, host);
  try {
    for (const sessionId of ['legacy-undo', 'legacy-edit']) {
      const requestId = randomUUID();
      await original.startIntake(requestId, process.cwd());
      await grouping.created(requestId, sessionId);
      await grouping.route(requestId, { decision: 'create_matter', title: 'Legacy' });
    }
  } finally {
    await grouping.close();
    await original.close();
  }
  await db.query('ALTER TABLE pier_intake_legacy.pier_matters_intakes DROP COLUMN created_summary');
  await db.query(
    "DELETE FROM pier_intake_legacy.pier_plugin_migrations WHERE plugin_id='matters' AND version=13",
  );
  for (let n = 0; n < 2; n++) {
    const migrated = new PostgresMattersStore(db);
    await migrated.init();
    await migrated.close();
  }
  const migration = await db.query(
    "SELECT name FROM pier_intake_legacy.pier_plugin_migrations WHERE plugin_id='matters' AND version=13",
  );
  assert.deepEqual(migration.rows, [{ name: '013_matters_intake_created_summary' }]);
  const rows = await db.query(
    'SELECT created_summary FROM pier_intake_legacy.pier_matters_intakes',
  );
  assert.deepEqual(rows.rows, [{ created_summary: null }, { created_summary: null }]);
  const reopened = new PostgresMattersStore(db);
  await reopened.init();
  const recovered = new Grouping(reopened, host);
  try {
    for (const sessionId of ['legacy-undo', 'legacy-edit']) {
      const intake = (await reopened.getSessionIntake(sessionId))!;
      assert.equal(intake.createdSummary, undefined);
      assert.equal((await reopened.requireMatter(intake.createdMatterId!)).summary, '');
      assert.equal((await recovered.show(sessionId)).canUndo, true);
    }
    const untouched = (await reopened.getSessionIntake('legacy-undo'))!;
    await recovered.undo('legacy-undo');
    assert.equal(await reopened.getMatter(untouched.createdMatterId!), undefined);
    assert.equal(await reopened.getBinding('legacy-undo'), undefined);
    assert.deepEqual(await reopened.listProjectRoots(untouched.createdMatterId!), []);
    const edited = (await reopened.getSessionIntake('legacy-edit'))!;
    await db.query('UPDATE pier_intake_legacy.pier_matters SET summary=$1 WHERE id=$2', [
      'Changed scope',
      edited.createdMatterId,
    ]);
    assert.equal((await recovered.show('legacy-edit')).manualOverride, false);
    assert.equal((await recovered.show('legacy-edit')).canUndo, false);
    await assert.rejects(async () => reopened.undoIntake(edited), { code: 'intake_undo_unsafe' });
    // Real SQL edits isolate the snapshot predicate from API manual-override marking.
    for (const summary of ['Changed scope', '']) {
      const sessionId = `snapshot-${summary || 'clear'}`;
      const requestId = randomUUID();
      await reopened.startIntake(requestId, process.cwd());
      await recovered.created(requestId, sessionId);
      const created = await recovered.route(requestId, {
        decision: 'create_matter',
        title: 'Snapshot',
        goal: 'Initial scope',
      });
      assert.equal((await recovered.show(sessionId)).canUndo, true);
      await db.query('UPDATE pier_intake_legacy.pier_matters SET summary=$1 WHERE id=$2', [
        summary,
        created.createdMatterId,
      ]);
      assert.equal((await recovered.show(sessionId)).manualOverride, false);
      assert.equal((await recovered.show(sessionId)).canUndo, false);
      await assert.rejects(async () => reopened.undoIntake(created), {
        code: 'intake_undo_unsafe',
      });
    }
  } finally {
    await recovered.close();
    await reopened.close();
  }
});

test(
  '1. Official plugin stores (cron, matters, usage) pass identical symmetric contracts on SQLite and PostgreSQL',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-phase2-plugins-contract-'));
    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const cronDir = join(root, 'cron-sqlite');
    await mkdir(cronDir, { mode: 0o700 });
    await runCronStoreContract(async () => ({
      store: new CronStore(cronDir),
      reopen: async () => new CronStore(cronDir),
    }));
    const cronPgDb = makeDirectPluginDb(pg.db, 'pier_plugin_cron');
    await runCronStoreContract(async () => {
      const store = new PostgresCronStore(cronPgDb);
      await store.init();
      return {
        store,
        reopen: async () => {
          const s = new PostgresCronStore(cronPgDb);
          await s.init();
          return s;
        },
      };
    });

    const mattersDir = join(root, 'matters-sqlite');
    await mkdir(mattersDir, { mode: 0o700 });
    await runMattersStoreContract(async () => ({
      store: new MattersStore(mattersDir),
      reopen: async () => new MattersStore(mattersDir),
    }));
    const mattersPgDb = makeDirectPluginDb(pg.db, 'pier_plugin_matters');
    await runMattersStoreContract(async () => {
      const store = new PostgresMattersStore(mattersPgDb);
      await store.init();
      return {
        store,
        reopen: async () => {
          const s = new PostgresMattersStore(mattersPgDb);
          await s.init();
          return s;
        },
      };
    });

    for (const name of ['project_roots', 'intakes', 'intake_roots', 'delegation_inputs']) {
      await mattersPgDb.query(`SELECT * FROM pier_plugin_matters.pier_matters_${name} LIMIT 0`);
    }
    await mattersPgDb.query(
      "UPDATE pier_plugin_matters.pier_matters_settings SET value='bad-json' WHERE key='matters_settings'",
    );
    const reopened = new PostgresMattersStore(mattersPgDb);
    await reopened.init();
    assert.equal((await reopened.getSettings()).autoWorktreeEnabled, false);
    await reopened.close();
    const usageDir = join(root, 'usage-sqlite');
    await mkdir(usageDir, { mode: 0o700 });
    await runUsageStoreContract(async () => ({
      store: new UsageStore(usageDir),
      reopen: async () => new UsageStore(usageDir),
    }));
    const usagePgDb = makeDirectPluginDb(pg.db, 'pier_plugin_usage');
    await runUsageStoreContract(async () => {
      const store = new PostgresUsageStore(usagePgDb);
      await store.init();
      return {
        store,
        reopen: async () => {
          const s = new PostgresUsageStore(usagePgDb);
          await s.init();
          return s;
        },
      };
    });
  },
);

test(
  '2. Full Hub with matters + cron + usage persists cleanly across stateless PG pod restart, keeps zero-regression SQLite default, and fails fast on broken PG DB',
  { timeout: 60_000 },
  async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'pier-phase2-hub-e2e-'));
    const sqliteHubDir = join(root, 'hub-sqlite');
    const pgHubDir1 = join(root, 'hub-pg-1');
    const pgHubDir2 = join(root, 'hub-pg-2');
    const workspaceDir = join(root, 'repo');
    await Promise.all([
      mkdir(sqliteHubDir, { mode: 0o700 }),
      mkdir(pgHubDir1, { mode: 0o700 }),
      mkdir(pgHubDir2, { mode: 0o700 }),
      mkdir(workspaceDir, { mode: 0o700 }),
    ]);

    const pg = await startEmbeddedPostgres();
    t.after(async () => {
      await pg.close();
      await rm(root, { recursive: true, force: true });
    });

    const nativeSessions = new Map<string, NativeSession>([
      [
        's-native-1',
        {
          nativeId: 's-native-1',
          title: 'Phase 2 Session',
          cwd: workspaceDir,
          updatedAt: '2026-01-01T00:00:00.000Z',
          activity: { state: 'idle' },
        },
      ],
    ]);
    const makeAdapter = (): Adapter => ({
      agent: 'codex',
      list: async () => [...nativeSessions.values()],
      lookup: async (id) => {
        const s = nativeSessions.get(id);
        if (!s) throw new PierError('session_not_found', 'Not found', 404);
        return s;
      },
      read: async (id) => {
        const s = nativeSessions.get(id);
        if (!s) throw new PierError('session_not_found', 'Not found', 404);
        return { session: s, access: { mode: 'reply' }, messages: [], turns: [] };
      },
      send: async (nativeId) => ({
        nativeId,
        turnId: randomUUID(),
      }),
    });

    // (a) Zero-regression default SQLite Hub: host.database is undefined and plugins use local SQLite
    let seenSqlitePluginDb: PluginPostgresDatabaseContext | undefined = makeDirectPluginDb(
      pg.db,
      'unused',
    );
    const probePlugin: PierPlugin = {
      protocolVersion: 1,
      id: 'db-probe',
      name: 'DB Probe',
      server(host) {
        seenSqlitePluginDb = host.database;
      },
    };
    const sqliteHub = await createPierHub({
      stateDir: sqliteHubDir,
      name: 'sqlite-hub',
      bindings: [{ adapter: makeAdapter(), source: workspaceDir }],
      plugins: [
        probePlugin,
        createMattersPlugin(),
        createCronPlugin(),
        createUsagePlugin({ disableStartupScan: true }),
      ],
    });
    t.after(() => sqliteHub.close());
    await sqliteHub.listen({ host: '127.0.0.1', port: 0 });
    assert.equal(sqliteHub.storage.driver, 'sqlite');
    assert.equal(sqliteHub.storage.pluginDatabase, undefined);
    assert.equal(seenSqlitePluginDb, undefined);
    assert.equal(existsSync(join(sqliteHubDir, 'events.sqlite')), true);
    assert.equal(existsSync(join(sqliteHubDir, 'matters.sqlite')), true);
    assert.equal(existsSync(join(sqliteHubDir, 'plugin-data', 'cron', 'cron.sqlite')), true);
    assert.equal(existsSync(join(sqliteHubDir, 'usage.sqlite')), true);
    await sqliteHub.close();

    // (b) Full PostgreSQL Hub #1 -> create matter + memory + grant + cron job + check usage -> restart into empty hub-pg-2
    const schema = 'pier_phase2_e2e';
    const hub1 = await createPierHub({
      stateDir: pgHubDir1,
      name: 'pg-hub',
      storage: createPostgresHubStorage({
        stateDir: pgHubDir1,
        name: 'pg-hub',
        executor: pg.db,
        schema,
      }),
      bindings: [{ adapter: makeAdapter(), source: workspaceDir }],
      plugins: [
        createMattersPlugin(),
        createCronPlugin(),
        createUsagePlugin({ disableStartupScan: true }),
      ],
    });
    t.after(() => hub1.close());
    assert.equal(hub1.storage.driver, 'postgres');
    assert.equal(hub1.storage.pluginDatabase?.schema, schema);
    assert.equal(existsSync(join(pgHubDir1, 'devices.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir1, 'pier.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir1, 'events.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir1, 'matters.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir1, 'plugin-data', 'cron', 'cron.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir1, 'usage.sqlite')), false);

    const url1 = await hub1.listen({ host: '127.0.0.1', port: 0 });
    const authHeader1 = {
      authorization: `Bearer ${hub1.masterToken}`,
      'content-type': 'application/json',
    };

    const matterRes = await fetch(`${url1}/api/matters`, {
      method: 'POST',
      headers: authHeader1,
      body: JSON.stringify({ title: 'Cloud Native Rollout', summary: 'Phase 2 PG' }),
    });
    assert.equal(matterRes.status, 200);
    const createdMatter = (await matterRes.json()) as { id: string; title: string };

    const memRes = await fetch(`${url1}/api/matters/${createdMatter.id}/memory/plan`, {
      method: 'PUT',
      headers: authHeader1,
      body: JSON.stringify({ title: 'Rollout Plan', content: 'Zero downtime cutover' }),
    });
    assert.equal(memRes.status, 200);

    const grantRes = await fetch(`${url1}/api/matters/${createdMatter.id}/grants`, {
      method: 'POST',
      headers: authHeader1,
      body: JSON.stringify({ mode: 'read-only', ttlSeconds: 3600, subject: 'reviewer' }),
    });
    assert.equal(grantRes.status, 200);
    const createdGrant = (await grantRes.json()) as { grantId: string; token: string };

    const cronRes = await fetch(`${url1}/api/plugins/cron/jobs`, {
      method: 'POST',
      headers: authHeader1,
      body: JSON.stringify({
        name: 'Nightly Check',
        kind: 'cron',
        cron: '0 2 * * *',
        timezone: 'UTC',
        targetMode: 'existing-session',
        sessionId: 'codex.s-native-1',
        prompt: 'Check status',
      }),
    });
    assert.equal(cronRes.status, 201);
    const createdCron = (await cronRes.json()) as { job: { id: string; name: string } };

    const usageRes1 = await fetch(`${url1}/api/plugins/usage/summary`, {
      headers: { authorization: `Bearer ${hub1.masterToken}` },
    });
    assert.equal(usageRes1.status, 200);

    const publishedEv = await hub1.events.publishPluginEvent('matters', {
      type: 'phase2.verified',
      resourceId: createdMatter.id,
      payload: { ok: true },
    });
    assert.ok(publishedEv.cursor >= 1);

    const originalMasterToken = hub1.masterToken;
    await hub1.close();

    // Restart Hub #2 on BRAND-NEW EMPTY stateDir + SAME PostgreSQL schema!
    const hub2 = await createPierHub({
      stateDir: pgHubDir2,
      name: 'pg-hub',
      storage: createPostgresHubStorage({
        stateDir: pgHubDir2,
        name: 'pg-hub',
        executor: pg.db,
        schema,
      }),
      bindings: [{ adapter: makeAdapter(), source: workspaceDir }],
      plugins: [
        createMattersPlugin(),
        createCronPlugin(),
        createUsagePlugin({ disableStartupScan: true }),
      ],
    });
    t.after(() => hub2.close());

    assert.equal(existsSync(join(pgHubDir2, 'events.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir2, 'matters.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir2, 'plugin-data', 'cron', 'cron.sqlite')), false);
    assert.equal(existsSync(join(pgHubDir2, 'usage.sqlite')), false);

    const url2 = await hub2.listen({ host: '127.0.0.1', port: 0 });
    assert.equal((await fetch(`${url2}/readyz`)).status, 200);

    const grantReadRes = await fetch(`${url2}/api/matters/${createdMatter.id}`, {
      headers: { authorization: `Bearer ${createdGrant.token}` },
    });
    assert.equal(grantReadRes.status, 200);
    const grantMatterSnap = (await grantReadRes.json()) as {
      matter: { id: string; title: string };
      memory: { own: Array<{ key: string; content: string }> };
    };
    assert.equal(grantMatterSnap.matter.title, 'Cloud Native Rollout');
    assert.equal(grantMatterSnap.memory.own[0]?.content, 'Zero downtime cutover');

    const cronListRes = await fetch(`${url2}/api/plugins/cron/jobs`, {
      headers: { authorization: `Bearer ${originalMasterToken}` },
    });
    assert.equal(cronListRes.status, 200);
    const cronList = (await cronListRes.json()) as { jobs: Array<{ id: string; name: string }> };
    assert.equal(
      cronList.jobs.some((j) => j.id === createdCron.job.id),
      true,
    );

    const replay2 = await hub2.events.replay(0);
    assert.equal(
      replay2.rows.some(
        (r) =>
          r.event.cursor === publishedEv.cursor &&
          r.event.type === 'plugin.matters.phase2.verified',
      ),
      true,
    );

    const migRes = await pg.db.query<{ plugin_id: string; version: number }>(
      `SELECT plugin_id, version FROM "${schema}"."pier_plugin_migrations" ORDER BY plugin_id ASC, version ASC`,
    );
    assert.deepEqual(
      migRes.rows.map((r) => ({ plugin_id: r.plugin_id, version: Number(r.version) })),
      [
        { plugin_id: 'cron', version: 1 },
        { plugin_id: 'cron', version: 2 },
        { plugin_id: 'cron', version: 3 },
        { plugin_id: 'cron', version: 4 },
        { plugin_id: 'cron', version: 5 },
        { plugin_id: 'matters', version: 1 },
        { plugin_id: 'matters', version: 2 },
        { plugin_id: 'matters', version: 3 },
        { plugin_id: 'matters', version: 4 },
        { plugin_id: 'matters', version: 5 },
        { plugin_id: 'matters', version: 6 },
        { plugin_id: 'matters', version: 7 },
        { plugin_id: 'matters', version: 8 },
        { plugin_id: 'matters', version: 9 },
        { plugin_id: 'matters', version: 10 },
        { plugin_id: 'matters', version: 11 },
        { plugin_id: 'matters', version: 12 },
        { plugin_id: 'matters', version: 13 },
        { plugin_id: 'matters', version: 14 },
        { plugin_id: 'matters', version: 15 },
        { plugin_id: 'matters', version: 16 },
        { plugin_id: 'matters', version: 17 },
        { plugin_id: 'matters', version: 18 },
        { plugin_id: 'matters', version: 19 },
        { plugin_id: 'matters', version: 20 },
        { plugin_id: 'matters', version: 21 },
        { plugin_id: 'matters', version: 22 },
        { plugin_id: 'matters', version: 23 },
        { plugin_id: 'matters', version: 24 },
        { plugin_id: 'matters', version: 25 },
        { plugin_id: 'matters', version: 26 },
        { plugin_id: 'matters', version: 27 },
        { plugin_id: 'matters', version: 28 },
        { plugin_id: 'matters', version: 29 },
        { plugin_id: 'matters', version: 30 },
        { plugin_id: 'matters', version: 31 },
        { plugin_id: 'matters', version: 32 },
        { plugin_id: 'matters', version: 33 },
        { plugin_id: 'matters', version: 34 },
        { plugin_id: 'matters', version: 35 },
        { plugin_id: 'matters', version: 36 },
        { plugin_id: 'usage', version: 1 },
        { plugin_id: 'usage', version: 2 },
      ],
    );

    // (c) Fail-Fast: broken PG database context causes all 3 plugins to throw immediately, NEVER falling back to SQLite!
    const failFastDir = join(root, 'fail-fast');
    await mkdir(failFastDir, { mode: 0o700 });
    const brokenDb: PluginPostgresDatabaseContext = {
      driver: 'postgres',
      schema: 'broken_schema',
      async query() {
        throw new Error('PG_UNREACHABLE');
      },
      async transaction() {
        throw new Error('PG_UNREACHABLE');
      },
      async ping() {
        return false;
      },
    };
    const fakeHost = {
      stateDir: failFastDir,
      options: {},
      database: brokenDb,
      async readOperation() {
        assert.fail('No operation reads before database initialization');
      },
      registerAgentTool() {},
      registerRoutes() {},
      registerAttentionProvider() {},
      registerCreatePromptContributor() {},
      registerSendPromptContributor() {},
      onEvent: () => () => {},
      onHumanSend: () => () => {},
      onSessionCreated: () => () => {},
      log() {},
    } as unknown as PierPluginServerHost;

    await assert.rejects(
      () => Promise.resolve(createCronPlugin().server!(fakeHost)),
      /PG_UNREACHABLE/,
    );
    await assert.rejects(
      () => Promise.resolve(createMattersPlugin().server!(fakeHost)),
      /PG_UNREACHABLE/,
    );
    await assert.rejects(
      () => Promise.resolve(createUsagePlugin({ disableStartupScan: true }).server!(fakeHost)),
      /PG_UNREACHABLE/,
    );
    assert.equal(existsSync(join(failFastDir, 'plugin-data', 'cron', 'cron.sqlite')), false);
    assert.equal(existsSync(join(failFastDir, 'matters.sqlite')), false);
    assert.equal(existsSync(join(failFastDir, 'usage.sqlite')), false);
  },
);
