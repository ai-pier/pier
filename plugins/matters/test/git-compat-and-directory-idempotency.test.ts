import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import Fastify from 'fastify';
import { PGlite } from '@electric-sql/pglite';
import { PierError, type Adapter, type NativeSession, type ReplySettings } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
} from '@ai-pier/core/plugin';
import { PierService } from '@ai-pier/core/service';
import { EventStore } from '../../../apps/daemon/src/event-store.ts';
import { SendJournal } from '../../../apps/daemon/src/journal.ts';
import { buildServer } from '../../../apps/daemon/src/server.ts';
import { Grouping } from '../src/grouping.ts';
import { MattersStore, PostgresMattersStore } from '../src/index.ts';
import { createMatterRouteContext } from '../src/routes/context.ts';
import { registerDirectoryRoutes } from '../src/routes/directory.ts';

function gitSync(cwd: string, args: string[]) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'QA Test',
      GIT_AUTHOR_EMAIL: 'qa@example.com',
      GIT_COMMITTER_NAME: 'QA Test',
      GIT_COMMITTER_EMAIL: 'qa@example.com',
    },
  });
}

test('QA2-D001: Git rev-parse compatibility on standard repo, subdir, linked worktree, and bare repo (Git 2.20.1)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'pier-qa2-d001-'));
  const repoDir = join(root, 'repo');
  const subDir = join(repoDir, 'packages', 'sub');
  const worktreeDir = join(root, 'repo-wt');
  const bareDir = join(root, 'bare.git');
  const stateDir = join(root, 'state');

  mkdirSync(subDir, { recursive: true });
  mkdirSync(bareDir, { recursive: true });
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });

  gitSync(repoDir, ['init']);
  writeFileSync(join(repoDir, 'README.md'), 'hello\n', 'utf8');
  gitSync(repoDir, ['add', 'README.md']);
  gitSync(repoDir, ['commit', '-m', 'init']);
  gitSync(repoDir, ['worktree', 'add', '-b', 'wt-branch', worktreeDir]);
  gitSync(bareDir, ['init', '--bare']);

  const store = new MattersStore(stateDir);
  const host = {
    stateDir,
    authorizeDirectory: () => {},
    notifyWorkspaceChange: () => {},
    log: () => {},
    listSessions: async () => ({ sessions: [] }),
  } as unknown as PierPluginServerHost;
  const grouping = new Grouping(store, host);

  try {
    const matter = store.createMatter({
      title: 'Git Compat Matter',
      summary: 'verify git rev-parse',
    });

    const root1 = await grouping.addRoot(matter.id, repoDir);
    const root2 = await grouping.addRoot(matter.id, subDir);
    const root3 = await grouping.addRoot(matter.id, worktreeDir);

    const expectedCommonGit = realpathSync(join(repoDir, '.git'));
    assert.equal(root1.rootKey, expectedCommonGit);
    assert.equal(root2.rootKey, expectedCommonGit);
    assert.equal(root3.rootKey, expectedCommonGit);

    // Intake candidates on standard repo, subdir, and linked worktree all resolve without 409 git_failed.
    const expectedRepoRoot = realpathSync(repoDir);
    for (const candidateCwd of [repoDir, subDir, worktreeDir]) {
      const intakeId = randomUUID();
      store.startIntake(intakeId, candidateCwd);
      const candidates = await grouping.candidates(intakeId);
      assert.equal(candidates.rootKey, expectedCommonGit);
      assert.equal(candidates.repoRoot, expectedRepoRoot);
      const matchedMatter =
        candidates.matchingMatters.some((m) => m.matterId === matter.id) ||
        candidates.parentProjectMatter?.id === matter.id ||
        Boolean(candidates.candidateParentMatters?.some((m) => m.matterId === matter.id));
      assert.ok(
        matchedMatter,
        `Expected matter ${matter.id} to match candidate cwd ${candidateCwd}`,
      );
    }

    // Bare repository must resolve cleanly without 409 git_failed.
    const bareRoot = await grouping.addRoot(matter.id, bareDir);
    const expectedBarePath = realpathSync(bareDir);
    assert.equal(bareRoot.rootKey, expectedBarePath);
    const bareIntakeId = randomUUID();
    store.startIntake(bareIntakeId, bareDir);
    const bareCandidates = await grouping.candidates(bareIntakeId);
    assert.equal(bareCandidates.rootKey, expectedBarePath);
    assert.equal(bareCandidates.repoRoot, expectedBarePath);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

class ReplayMockAdapter implements Adapter {
  readonly agent = 'codex';
  readonly supportsPierMcp = true;
  readonly supportsDisallowedTools = true;
  readonly sessions = new Map<string, NativeSession>();
  readonly sent: Array<{ nativeId: string; text: string; settings?: ReplySettings }> = [];
  sendDelayMs = 0;

  seed(nativeId: string, cwd: string, title: string) {
    this.sessions.set(nativeId, {
      nativeId,
      title,
      cwd,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    });
  }
  async list() {
    return [...this.sessions.values()];
  }
  async lookup(nativeId: string) {
    const s = this.sessions.get(nativeId);
    if (!s) throw new PierError('session_not_found', '会话不存在。', 404);
    return s;
  }
  async read(nativeId: string) {
    const session = await this.lookup(nativeId);
    return { session, messages: [], turns: [], access: { mode: 'reply' as const } };
  }
  async send(nativeId: string, text: string, _images?: unknown, settings?: ReplySettings) {
    await this.lookup(nativeId);
    if (this.sendDelayMs > 0) await delay(this.sendDelayMs);
    this.sent.push({ nativeId, text, settings });
    return { nativeId, turnId: `turn-${this.sent.length}` };
  }
}

function pgliteDatabaseContext(pg: PGlite): PluginPostgresDatabaseContext {
  const makeExecutor = (runner: Pick<PGlite, 'query'>): PluginSqlExecutor => ({
    async query<TRow extends Record<string, unknown>>(sql: string, params?: readonly unknown[]) {
      const res = await runner.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  });
  return {
    driver: 'postgres',
    schema: 'public',
    ...makeExecutor(pg),
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(makeExecutor(tx)));
    },
    async ping() {
      return true;
    },
  };
}

for (const backend of ['sqlite', 'postgres'] as const) {
  test(`QA2-D002 (${backend}): same requestId replay returns original call without 409 or duplicate audit; payload conflict rejects 409 without polluting audit`, async () => {
    const dir = mkdtempSync(join(tmpdir(), `pier-qa2-d002-${backend}-`));
    const adapter = new ReplayMockAdapter();
    adapter.seed('caller-1', dir, 'Caller');
    adapter.seed('target-1', dir, 'Target');
    const service = new PierService([{ adapter, source: dir }], () => true);
    const prefix = service.runtimeRoots().find(({ agent }) => agent === 'codex')!.sourcePrefix;
    const callerSessionId = `${prefix}.caller-1`;
    const targetSessionId = `${prefix}.target-1`;

    const events = new EventStore(dir);
    const journal = new SendJournal(dir);
    const daemon = buildServer({ service, journal, events, plugins: [] });

    const pg = backend === 'postgres' ? new PGlite() : undefined;
    const store =
      backend === 'postgres'
        ? new PostgresMattersStore(pgliteDatabaseContext(pg!))
        : new MattersStore(dir);
    if (store instanceof PostgresMattersStore) {
      await store.init();
    }

    const pluginApp = Fastify();
    pluginApp.setErrorHandler((err: unknown, _req, reply) => {
      const status = err instanceof PierError ? err.status : 500;
      const code = err instanceof PierError ? err.code : 'internal_error';
      const message = err instanceof Error ? err.message : String(err);
      reply.status(status).send({ error: { code, message } });
    });

    const host = {
      stateDir: dir,
      notifyWorkspaceChange: () => {},
      log: () => {},
      getRequestPrincipal: () => ({ id: 'admin', role: 'admin' }),
      getMcpCaller: () => undefined,
      captureSubject: () => ({ kind: 'token' }),
      requestAs: async <T>(
        _subject: unknown,
        req: { method: string; url: string; payload?: unknown },
      ) => {
        const res = await daemon.inject({
          method: req.method as 'GET' | 'POST',
          url: req.url,
          headers: { authorization: `Bearer ${journal.token}` },
          ...(req.payload !== undefined ? { payload: req.payload as Record<string, unknown> } : {}),
        });
        const body = res.json() as Record<string, unknown>;
        if (res.statusCode >= 400) {
          const errObj = (body.error ?? body) as { code?: string; message?: string };
          throw new PierError(
            errObj.code ?? 'call_failed',
            errObj.message ?? 'failed',
            res.statusCode,
          );
        }
        return body as T;
      },
    } as unknown as PierPluginServerHost;

    const ctx = createMatterRouteContext(host, store, {} as never);
    registerDirectoryRoutes(pluginApp, ctx);

    // Second independent route instance sharing the same DB (simulates multi-instance deployment).
    const pluginApp2 = Fastify();
    pluginApp2.setErrorHandler((err: unknown, _req, reply) => {
      const status = err instanceof PierError ? err.status : 500;
      const code = err instanceof PierError ? err.code : 'internal_error';
      const message = err instanceof Error ? err.message : String(err);
      reply.status(status).send({ error: { code, message } });
    });
    const ctx2 = createMatterRouteContext(host, store, {} as never);
    registerDirectoryRoutes(pluginApp2, ctx2);

    try {
      const entry = await store.createExternalCoordinator({
        name: 'Target Coord',
        module: 'core',
        description: 'Handles core requests',
        sessionId: targetSessionId,
        maxRelayRounds: 3,
      });

      const requestId = randomUUID();
      const payload = {
        text: 'Please check QA2-D002 idempotency',
        fromSessionId: callerSessionId,
        replyMode: 'caller-waits' as const,
        requestId,
      };

      // 1. Concurrent replay across TWO independent route instances produces strictly 1 audit & 1 turn.
      const [res1, resConcurrent] = await Promise.all([
        pluginApp.inject({
          method: 'POST',
          url: `/plugins/matters/directory/${entry.id}/call`,
          payload,
        }),
        pluginApp2.inject({
          method: 'POST',
          url: `/plugins/matters/directory/${entry.id}/call`,
          payload,
        }),
      ]);
      assert.equal(res1.statusCode, 200);
      assert.equal(resConcurrent.statusCode, 200);
      const body1 = res1.json() as { call: { id: string; relayRound: number; status: string } };
      const bodyConcurrent = resConcurrent.json() as {
        call: { id: string; relayRound: number; status: string };
      };
      assert.equal(body1.call.relayRound, 1);
      assert.equal(body1.call.status, 'sent');
      assert.equal(bodyConcurrent.call.id, body1.call.id);
      assert.equal(adapter.sent.length, 1);

      const auditsAfterConcurrent = (
        await store.listDirectoryCalls({ directoryId: entry.id })
      ).filter((c) => c.requestId === requestId);
      assert.equal(
        auditsAfterConcurrent.length,
        1,
        'Dual-instance replay must produce 1 audit row',
      );

      // 2. Sequential replay with identical requestId + payload returns original call idempotently.
      const res2 = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload,
      });
      assert.equal(res2.statusCode, 200);
      const body2 = res2.json() as { call: { id: string; relayRound: number; status: string } };
      assert.equal(body2.call.id, body1.call.id);
      assert.equal(body2.call.relayRound, 1);
      assert.equal(adapter.sent.length, 1, 'Replay must not dispatch a second runtime turn');

      // 3. Conflict: modifying text, relayRound, self-call, or calling disabled entry all reject 409 with 0 extra audits.
      for (const conflictingPayload of [
        { ...payload, text: 'Different payload with same requestId' },
        { ...payload, relayRound: 2 },
        { ...payload, fromSessionId: targetSessionId },
      ]) {
        const resConflict = await pluginApp.inject({
          method: 'POST',
          url: `/plugins/matters/directory/${entry.id}/call`,
          payload: conflictingPayload,
        });
        assert.equal(resConflict.statusCode, 409);
        assert.equal(
          (resConflict.json() as { error: { code: string } }).error.code,
          'request_conflict',
        );
      }

      // Disabling the target and replaying same requestId with modified text also rejects 409 with 0 dirty audit.
      await store.updateExternalCoordinator(entry.id, { enabled: false });
      const resDisabledConflict = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: { ...payload, text: 'Disabled conflict text' },
      });
      assert.equal(resDisabledConflict.statusCode, 409);
      assert.equal(
        (resDisabledConflict.json() as { error: { code: string } }).error.code,
        'request_conflict',
      );

      const auditsAfterAllConflicts = (
        await store.listDirectoryCalls({ directoryId: entry.id })
      ).filter((c) => c.requestId === requestId);
      assert.equal(
        auditsAfterAllConflicts.length,
        1,
        'Conflicting requestId must never append extra dirty audit rows',
      );

      // 4. P1-2: In-flight race — while valid request is mid-delivery, a concurrent same-requestId
      //    self-call must be rejected with 409 request_conflict (0 blocked_loop overwrite),
      //    and the original valid request completes 200 with its 'sent' audit intact!
      await store.updateExternalCoordinator(entry.id, { enabled: true });
      const inflightRequestId = randomUUID();
      adapter.sendDelayMs = 120;
      const validInflightPromise = pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: 'Valid in-flight call',
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: inflightRequestId,
        },
      });
      await delay(25);
      const racingSelfCallRes = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: 'Racing self-call with same requestId',
          fromSessionId: targetSessionId,
          replyMode: 'caller-waits' as const,
          requestId: inflightRequestId,
        },
      });
      const validInflightRes = await validInflightPromise;
      adapter.sendDelayMs = 0;

      assert.equal(racingSelfCallRes.statusCode, 409);
      assert.equal(
        (racingSelfCallRes.json() as { error: { code: string } }).error.code,
        'request_conflict',
      );
      assert.equal(validInflightRes.statusCode, 200);
      const inflightAudits = (await store.listDirectoryCalls({ directoryId: entry.id })).filter(
        (c) => c.requestId === inflightRequestId,
      );
      assert.equal(inflightAudits.length, 1);
      assert.equal(inflightAudits[0]?.status, 'sent');
      assert.equal(await store.getDirectoryCallClaim(inflightRequestId), undefined);

      // Increase maxRelayRounds so subsequent recovery scenarios stay within loop budget.
      await store.updateExternalCoordinator(entry.id, { maxRelayRounds: 10 });

      const computeFp = (text: string, relayRound: number | null = null) =>
        createHash('sha256')
          .update(
            JSON.stringify({
              directoryId: entry.id,
              targetSessionId: entry.sessionId,
              callerKey: callerSessionId,
              replyMode: 'caller-waits',
              requestedRound: relayRound,
              text,
              disallowedTools: null,
            }),
          )
          .digest('hex');

      // 5. P1-2 (SIGKILL before delivery): dead instance left orphaned 'claimed' row in DB,
      //    host has NO operation (404) -> new instance recovers cleanly to 200 sent (1 turn, 1 audit, 0 claims).
      const crashBeforeId = randomUUID();
      const crashBeforeText = 'SIGKILL before delivery recovery';
      await store.claimDirectoryCall({
        requestId: crashBeforeId,
        directoryId: entry.id,
        directoryName: entry.name,
        fromSessionId: callerSessionId,
        targetSessionId: entry.sessionId,
        replyMode: 'caller-waits',
        messagePreview: crashBeforeText,
        requestFingerprint: computeFp(crashBeforeText),
        ownerInstanceId: 'dead-crashed-instance-before',
        relayRound: 1,
      });
      await delay(120);
      const turnsBeforeCrashPre = adapter.sent.length;
      const resRecoverBefore = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: crashBeforeText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: crashBeforeId,
        },
      });
      assert.equal(resRecoverBefore.statusCode, 200);
      assert.equal(adapter.sent.length, turnsBeforeCrashPre + 1);
      const beforeAudit = await store.getDirectoryCallByRequestId(crashBeforeId);
      assert.equal(beforeAudit?.status, 'sent');
      assert.equal(await store.getDirectoryCallClaim(crashBeforeId), undefined);

      // 6. P1-2 (SIGKILL after delivery, before audit write): host operation already completed,
      //    dead instance left orphaned claim and 0 audit -> replay settles 'sent' with ZERO re-delivery!
      const crashAfterId = randomUUID();
      const crashAfterText = 'SIGKILL after delivery before audit';
      // Deliver directly to daemon journal so host operation is already 'completed'.
      const preDeliverRes = await daemon.inject({
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(entry.sessionId)}/messages`,
        headers: { authorization: `Bearer ${journal.token}` },
        payload: {
          text: `[external-directory-call round=1/10 target=${entry.name} replyMode=caller-waits]\nAnswer directly in this turn (replyMode=caller-waits) without triggering an extra relay back; respect the round limit (1/10).\n\n${crashAfterText}`,
          requestId: crashAfterId,
          replyMode: 'caller-waits',
          fromSessionId: callerSessionId,
        },
      });
      assert.equal(preDeliverRes.statusCode, 200);
      await store.claimDirectoryCall({
        requestId: crashAfterId,
        directoryId: entry.id,
        directoryName: entry.name,
        fromSessionId: callerSessionId,
        targetSessionId: entry.sessionId,
        replyMode: 'caller-waits',
        messagePreview: crashAfterText,
        requestFingerprint: computeFp(crashAfterText),
        ownerInstanceId: 'dead-crashed-instance-after',
        relayRound: 1,
      });
      const turnsBeforeCrashPost = adapter.sent.length;
      const resRecoverAfter = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: crashAfterText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: crashAfterId,
        },
      });
      assert.equal(resRecoverAfter.statusCode, 200);
      assert.equal(
        adapter.sent.length,
        turnsBeforeCrashPost,
        'Post-delivery crash recovery must NOT dispatch a duplicate runtime turn',
      );
      const afterAudit = await store.getDirectoryCallByRequestId(crashAfterId);
      assert.equal(afterAudit?.status, 'sent');
      assert.equal(await store.getDirectoryCallClaim(crashAfterId), undefined);

      // 7. P1-2 (Post-delivery audit write DB failure): delivery succeeds, first audit write throws;
      //    must NOT write status='failed'; replay settles 'sent' with ZERO re-delivery!
      const auditFailId = randomUUID();
      const auditFailText = 'Post-delivery audit DB failure isolation';
      const origRecordAndSettle = store.recordDirectoryCallAndSettleClaim.bind(store);
      let failOnce = true;
      store.recordDirectoryCallAndSettleClaim = ((input) => {
        if (failOnce && input.requestId === auditFailId && input.status === 'sent') {
          failOnce = false;
          throw new Error('simulated transient DB error during sent audit write');
        }
        return origRecordAndSettle(input);
      }) as typeof store.recordDirectoryCallAndSettleClaim;

      const turnsBeforeAuditErr = adapter.sent.length;
      const resAuditFail = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: auditFailText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: auditFailId,
        },
      });
      store.recordDirectoryCallAndSettleClaim = origRecordAndSettle;
      assert.equal(resAuditFail.statusCode, 500);
      assert.equal(adapter.sent.length, turnsBeforeAuditErr + 1);
      // Must NOT have miswritten status='failed', and must retain claim for recovery!
      assert.equal(await store.getDirectoryCallByRequestId(auditFailId), undefined);
      assert.ok(await store.getDirectoryCallClaim(auditFailId));

      // Replay settles 'sent' cleanly with 0 duplicate delivery and 0 leftover claim.
      const resAuditRecover = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: auditFailText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: auditFailId,
        },
      });
      assert.equal(resAuditRecover.statusCode, 200);
      assert.equal(
        adapter.sent.length,
        turnsBeforeAuditErr + 1,
        'Replay after post-delivery audit failure must NOT re-deliver',
      );
      const recoveredAudit = await store.getDirectoryCallByRequestId(auditFailId);
      assert.equal(recoveredAudit?.status, 'sent');
      assert.equal(await store.getDirectoryCallClaim(auditFailId), undefined);

      // 8. P1-2 (Foreign completed operation with same requestId):
      //    (a) Same session, different text completed first -> Directory call MUST reject 409 both
      //        on initial call AND on replay from a new coordinator instance, with 0 sent audit & 0 dangling claim.
      const sameSessForeignId = randomUUID();
      const sameSessForeignRes = await daemon.inject({
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(entry.sessionId)}/messages`,
        headers: { authorization: `Bearer ${journal.token}` },
        payload: {
          text: 'Unrelated ordinary message on same session',
          requestId: sameSessForeignId,
        },
      });
      assert.equal(sameSessForeignRes.statusCode, 200);

      const turnsBeforeSameSessForeign = adapter.sent.length;
      const firstForeignCall = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: 'Directory call reusing same-session foreign requestId',
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: sameSessForeignId,
        },
      });
      assert.equal(firstForeignCall.statusCode, 409);
      assert.equal(
        (firstForeignCall.json() as { error: { code: string } }).error.code,
        'request_conflict',
      );
      assert.equal(await store.getDirectoryCallClaim(sameSessForeignId), undefined);
      assert.equal((await store.getDirectoryCallByRequestId(sameSessForeignId))?.status, 'failed');

      const replayForeignCall = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: 'Directory call reusing same-session foreign requestId',
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: sameSessForeignId,
        },
      });
      assert.equal(replayForeignCall.statusCode, 409);
      assert.equal(adapter.sent.length, turnsBeforeSameSessForeign);
      assert.equal((await store.getDirectoryCallByRequestId(sameSessForeignId))?.status, 'failed');

      //    (b) Cross-session completed message + orphaned claim from a crashed instance ->
      //        new coordinator recovery MUST verify ownership and reject 409 (0 false 'sent' audit, 0 claim).
      const crossSessForeignId = randomUUID();
      const crossSessForeignRes = await daemon.inject({
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(callerSessionId)}/messages`,
        headers: { authorization: `Bearer ${journal.token}` },
        payload: {
          text: 'Completed operation on a different session',
          requestId: crossSessForeignId,
        },
      });
      assert.equal(crossSessForeignRes.statusCode, 200);
      const crossSessDirText = 'Directory call colliding with cross-session completed op';
      await store.claimDirectoryCall({
        requestId: crossSessForeignId,
        directoryId: entry.id,
        directoryName: entry.name,
        fromSessionId: callerSessionId,
        targetSessionId: entry.sessionId,
        replyMode: 'caller-waits',
        messagePreview: crossSessDirText,
        requestFingerprint: computeFp(crossSessDirText),
        ownerInstanceId: 'dead-instance-cross-session-collision',
        relayRound: 1,
      });
      const turnsBeforeCrossForeign = adapter.sent.length;
      const crossRecoverRes = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: crossSessDirText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: crossSessForeignId,
        },
      });
      assert.equal(crossRecoverRes.statusCode, 409);
      assert.equal(
        (crossRecoverRes.json() as { error: { code: string } }).error.code,
        'request_conflict',
      );
      assert.equal(adapter.sent.length, turnsBeforeCrossForeign);
      assert.equal(await store.getDirectoryCallClaim(crossSessForeignId), undefined);
      assert.equal((await store.getDirectoryCallByRequestId(crossSessForeignId))?.status, 'failed');

      //    (c) Same-session different-content completed op + orphaned claim from a crashed instance ->
      //        new coordinator recovery MUST verify payload via host idempotency and reject 409 (0 false 'sent').
      const sameSessOrphanId = randomUUID();
      const sameSessOrphanPre = await daemon.inject({
        method: 'POST',
        url: `/api/sessions/${encodeURIComponent(entry.sessionId)}/messages`,
        headers: { authorization: `Bearer ${journal.token}` },
        payload: {
          text: 'Different completed message on target session',
          requestId: sameSessOrphanId,
        },
      });
      assert.equal(sameSessOrphanPre.statusCode, 200);
      const sameSessOrphanText = 'Directory call text that does not match completed op';
      await store.claimDirectoryCall({
        requestId: sameSessOrphanId,
        directoryId: entry.id,
        directoryName: entry.name,
        fromSessionId: callerSessionId,
        targetSessionId: entry.sessionId,
        replyMode: 'caller-waits',
        messagePreview: sameSessOrphanText,
        requestFingerprint: computeFp(sameSessOrphanText),
        ownerInstanceId: 'dead-instance-same-session-collision',
        relayRound: 1,
      });
      const turnsBeforeSameOrphan = adapter.sent.length;
      const sameOrphanRes = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${entry.id}/call`,
        payload: {
          text: sameSessOrphanText,
          fromSessionId: callerSessionId,
          replyMode: 'caller-waits' as const,
          requestId: sameSessOrphanId,
        },
      });
      assert.equal(sameOrphanRes.statusCode, 409);
      assert.equal(
        (sameOrphanRes.json() as { error: { code: string } }).error.code,
        'request_conflict',
      );
      assert.equal(adapter.sent.length, turnsBeforeSameOrphan);
      assert.equal(await store.getDirectoryCallClaim(sameSessOrphanId), undefined);
      assert.equal((await store.getDirectoryCallByRequestId(sameSessOrphanId))?.status, 'failed');

      // 9. P1 (Crash after delivery + directory config mutated during crash window):
      //    Delivery succeeds with maxRelayRounds=3, name='Config Drift Coord', defaultDisallowedTools=['Bash'],
      //    then crashes before audit write; config is mutated to maxRelayRounds=4, new name, and
      //    defaultDisallowedTools=['Bash', 'Edit'] before a new coordinator instance replays the same requestId.
      //    Recovery MUST verify via persisted dispatched_payload_json, settle 200 'sent' with 0 duplicate
      //    deliveries and 0 leftover claims; subsequent replay after another config edit also stays 200 'sent'.
      const configDriftEntry = await store.createExternalCoordinator({
        name: 'Config Drift Coord',
        module: 'config-drift-mod',
        description: 'Tests immutable dispatch snapshot across config edits during crash recovery',
        sessionId: targetSessionId,
        maxRelayRounds: 3,
        defaultDisallowedTools: ['Bash'],
      });
      const driftRequestId = randomUUID();
      const driftText = 'Immutable dispatch snapshot across config drift';
      const origRecordAndSettleDrift = store.recordDirectoryCallAndSettleClaim.bind(store);
      let failDriftAuditOnce = true;
      store.recordDirectoryCallAndSettleClaim = ((input) => {
        if (failDriftAuditOnce && input.requestId === driftRequestId && input.status === 'sent') {
          failDriftAuditOnce = false;
          throw new Error('simulated crash after delivery before audit write');
        }
        return origRecordAndSettleDrift(input);
      }) as typeof store.recordDirectoryCallAndSettleClaim;

      const turnsBeforeDrift = adapter.sent.length;
      const driftInitialRes = await pluginApp.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${configDriftEntry.id}/call`,
        payload: {
          text: driftText,
          replyMode: 'caller-waits' as const,
          requestId: driftRequestId,
        },
      });
      store.recordDirectoryCallAndSettleClaim = origRecordAndSettleDrift;
      assert.equal(driftInitialRes.statusCode, 500);
      assert.equal(adapter.sent.length, turnsBeforeDrift + 1);
      assert.equal(await store.getDirectoryCallByRequestId(driftRequestId), undefined);
      const driftClaim = await store.getDirectoryCallClaim(driftRequestId);
      assert.ok(driftClaim, 'claim must remain persisted after post-delivery crash');
      assert.ok(
        driftClaim.dispatchedPayloadJson,
        'claim must persist exact dispatched_payload_json before host POST',
      );

      // Mutate all mutable directory config fields during the crash window.
      await store.updateExternalCoordinator(configDriftEntry.id, {
        maxRelayRounds: 4,
        name: 'Config Drift Coord Renamed',
        defaultDisallowedTools: ['Bash', 'Edit'],
      });

      // New coordinator instance recovers from orphaned claim using the immutable snapshot.
      const driftRecoverRes = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${configDriftEntry.id}/call`,
        payload: {
          text: driftText,
          replyMode: 'caller-waits' as const,
          requestId: driftRequestId,
        },
      });
      assert.equal(driftRecoverRes.statusCode, 200);
      const driftRecoverBody = driftRecoverRes.json() as {
        call: { id: string; requestId: string; status: string };
        receipt: { nativeId: string; turnId?: string };
      };
      assert.equal(driftRecoverBody.call.status, 'sent');
      assert.equal(driftRecoverBody.call.requestId, driftRequestId);
      assert.ok(driftRecoverBody.receipt.nativeId);
      assert.equal(
        adapter.sent.length,
        turnsBeforeDrift + 1,
        'Crash recovery after config mutation must NOT dispatch a duplicate turn',
      );
      assert.equal(await store.getDirectoryCallClaim(driftRequestId), undefined);
      const driftAudits = await store.listDirectoryCalls({ directoryId: configDriftEntry.id });
      assert.equal(driftAudits.length, 1);
      assert.equal(driftAudits[0]?.status, 'sent');

      // Mutate config a second time and verify regular replay of already-settled 'sent' call also succeeds!
      await store.updateExternalCoordinator(configDriftEntry.id, {
        maxRelayRounds: 5,
        name: 'Config Drift Coord v3',
        defaultDisallowedTools: ['Bash', 'Edit', 'Write'],
      });
      const driftSettledReplay = await pluginApp2.inject({
        method: 'POST',
        url: `/plugins/matters/directory/${configDriftEntry.id}/call`,
        payload: {
          text: driftText,
          replyMode: 'caller-waits' as const,
          requestId: driftRequestId,
        },
      });
      assert.equal(driftSettledReplay.statusCode, 200);
      const driftSettledBody = driftSettledReplay.json() as {
        call: { id: string; status: string };
        receipt: { nativeId: string; turnId?: string };
      };
      assert.equal(driftSettledBody.call.id, driftRecoverBody.call.id);
      assert.equal(driftSettledBody.call.status, 'sent');
      assert.equal(driftSettledBody.receipt.turnId, driftRecoverBody.receipt.turnId);
      assert.equal(adapter.sent.length, turnsBeforeDrift + 1);
      assert.equal(
        (await store.listDirectoryCalls({ directoryId: configDriftEntry.id })).length,
        1,
      );
    } finally {
      await pluginApp2.close();
      await pluginApp.close();
      await daemon.close();
      events.close();
      journal.close();
      if (store instanceof MattersStore) store.close();
      await pg?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

test('P1-3: SQLite legacy upgrade deduplicating [failed, sent] with same request_id preserves sent row', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-qa2-d002-sqlite-dedup-'));
  const dbPath = join(dir, 'matters.sqlite');
  const sharedRequestId = randomUUID();
  try {
    // Seed a legacy SQLite DB without unique index containing [failed (earlier), sent (later)].
    const legacyDb = new DatabaseSync(dbPath);
    try {
      legacyDb.exec(`
        CREATE TABLE matter_directory_calls (
          id TEXT PRIMARY KEY,
          directory_id TEXT NOT NULL,
          directory_name TEXT NOT NULL,
          from_session_id TEXT,
          target_session_id TEXT NOT NULL,
          request_id TEXT NOT NULL,
          relay_round INTEGER NOT NULL CHECK(relay_round >= 1),
          reply_mode TEXT NOT NULL CHECK(reply_mode IN ('send-back','caller-waits','none')),
          status TEXT NOT NULL CHECK(status IN ('sent','blocked_loop','failed')),
          error_code TEXT,
          message_preview TEXT NOT NULL DEFAULT '',
          created_at TEXT NOT NULL
        );
      `);
      legacyDb
        .prepare(
          `INSERT INTO matter_directory_calls
            (id, directory_id, directory_name, from_session_id, target_session_id, request_id, relay_round, reply_mode, status, error_code, message_preview, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'call-failed-first',
          'dir-1',
          'Coord',
          'codex.c1',
          'codex.t1',
          sharedRequestId,
          1,
          'caller-waits',
          'failed',
          'temporary_error',
          'hello',
          '2026-12-30T00:00:00.000Z',
        );
      legacyDb
        .prepare(
          `INSERT INTO matter_directory_calls
            (id, directory_id, directory_name, from_session_id, target_session_id, request_id, relay_round, reply_mode, status, error_code, message_preview, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'call-sent-second',
          'dir-1',
          'Coord',
          'codex.c1',
          'codex.t1',
          sharedRequestId,
          1,
          'caller-waits',
          'sent',
          null,
          'hello',
          '2026-12-30T00:00:05.000Z',
        );
    } finally {
      legacyDb.close();
    }

    const upgraded = new MattersStore(dir);
    try {
      const kept = upgraded.getDirectoryCallByRequestId(sharedRequestId);
      assert.ok(kept);
      assert.equal(kept.id, 'call-sent-second');
      assert.equal(kept.status, 'sent');
      const all = upgraded.listDirectoryCalls({ directoryId: 'dir-1' });
      assert.equal(all.length, 1);
      assert.equal(all[0]?.status, 'sent');
    } finally {
      upgraded.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
