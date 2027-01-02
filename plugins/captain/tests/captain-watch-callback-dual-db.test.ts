import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { PierError, parseSystemEnvelopes } from '../../../packages/core/src/index.ts';
import type { PierPluginServerHost } from '../../../packages/core/src/plugin.ts';
import { CaptainCaptureExclusions } from '../src/capture-exclusions.ts';
import { isSyntheticUserEnvelopeMessage } from '../src/collector-child-relay.ts';
import { evaluateOpenItemExternalResolution } from '../src/inbox-reconciliation.ts';
import type { CaptainInboxItem, CaptainScope } from '../src/model.ts';
import { reconcileCaptainInflightRoutes } from '../src/route-reconciliation.ts';
import { evaluateStandaloneSessionScope, normalizeCaptainScope } from '../src/scope.ts';
import { captainScopeSchema } from '../src/schemas.ts';
import type { CaptainStore } from '../src/store/contract.ts';
import { PostgresCaptainStore } from '../src/store/postgres.ts';
import { buildRouteWatchMergeKey } from '../src/store/route-watch.ts';
import { SqliteCaptainStore } from '../src/store/sqlite.ts';
import { CaptainWatchCallbackCoordinator } from '../src/watch-callback-coordinator.ts';
import {
  MAX_WATCH_EVENT_LINE_CHARS,
  MAX_WATCH_EVENT_PREVIEW_CHARS,
  formatCaptainWatchEventLine,
  formatCaptainWatchEventsEnvelope,
  isCaptainWatchEventsEnvelope,
  parseCaptainWatchEventsEnvelope,
} from '../src/watch-callback-format.ts';
import {
  TriageTestAdapter,
  V2_TEST_SOURCE,
  createPgliteContext,
  startCaptainV2Hub,
  waitForCondition,
} from './helpers.ts';

async function openCaptainStoreForBackend(
  backend: 'sqlite' | 'postgres',
  dir: string,
  pglite?: PGlite,
): Promise<CaptainStore> {
  if (backend === 'postgres') {
    assert.ok(pglite);
    const pg = new PostgresCaptainStore(createPgliteContext(pglite));
    await pg.init();
    return pg;
  }
  return new SqliteCaptainStore(dir);
}

async function verifyMigrationV7Applied(
  backend: 'sqlite' | 'postgres',
  dir: string,
  pglite?: PGlite,
): Promise<void> {
  if (backend === 'postgres') {
    assert.ok(pglite);
    const res = await pglite.query<{ version: number | string; name: string }>(
      "SELECT version, name FROM public.pier_plugin_migrations WHERE plugin_id = 'captain' AND version = 7",
    );
    assert.equal(res.rows.length, 1, 'PG migration v7 row must exist');
    assert.equal(res.rows[0]?.name, '007_captain_watch_callbacks_and_route_watch');
    return;
  }
  const db = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'), {
    readOnly: true,
  });
  try {
    const cols = db.prepare('PRAGMA table_info(captain_routes)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    for (const expected of [
      'watch_state',
      'watch_baseline_turn_id',
      'watch_baseline_at',
      'watch_merge_key',
      'callback_request_id',
      'callback_outcome',
      'settled_at',
    ]) {
      assert.ok(colNames.has(expected), `SQLite captain_routes missing v7 column ${expected}`);
    }
    const tbl = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'captain_watch_cursors'",
      )
      .get() as { name?: string } | undefined;
    assert.equal(
      tbl?.name,
      'captain_watch_cursors',
      'SQLite captain_watch_cursors table must exist',
    );
  } finally {
    db.close();
  }
}

test('watch-callback format enforces <=220 chars/line, <=100 preview, redacts secrets, and never closes open inbox cards', () => {
  const longSecretText = [
    '## Final Deliverable Ready — **v0.16.60**',
    'Token sk-1234567890abcdefghijklmnop Bearer supersecret-jwt-token-xyz should never appear.',
    'Extra paragraph that must never be inlined into the watch envelope body '.repeat(12),
  ].join('\n');

  const leadLine = formatCaptainWatchEventLine({
    scopeKind: 'matter_lead',
    sessionId: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.lead-session-very-long-identifier-0001',
    title: 'Quarterly Architecture Migration And Verification Tracking Title That Is Very Long',
    matterId: 'matter-12345678-1234-1234-1234-1234567890ab',
    routeId: 'route-12345678-1234-1234-1234-1234567890ab',
    outcome: 'completed',
    merged: 3,
    preview: longSecretText,
  });

  const standaloneLine = formatCaptainWatchEventLine({
    scopeKind: 'standalone',
    sessionId: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.standalone-1',
    title: 'Standalone Refactor Session',
    outcome: 'failed',
    preview: 'Build failed: Bearer abcdef1234567890 secret=my-password-value \n second line',
  });

  assert.ok(
    leadLine.length <= MAX_WATCH_EVENT_LINE_CHARS,
    `leadLine exceeded ${MAX_WATCH_EVENT_LINE_CHARS}: ${leadLine.length} (${leadLine})`,
  );
  assert.ok(
    standaloneLine.length <= MAX_WATCH_EVENT_LINE_CHARS,
    `standaloneLine exceeded ${MAX_WATCH_EVENT_LINE_CHARS}: ${standaloneLine.length}`,
  );
  assert.equal(leadLine.includes('\n'), false);
  assert.equal(standaloneLine.includes('\n'), false);
  assert.equal(leadLine.includes('sk-1234567890'), false);
  assert.equal(standaloneLine.includes('abcdef1234567890'), false);
  assert.equal(standaloneLine.includes('my-password-value'), false);

  const envelope = formatCaptainWatchEventsEnvelope([
    {
      scopeKind: 'matter_lead',
      sessionId: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.lead-1',
      title: 'Release Checklist',
      matterId: 'matter-01',
      routeId: 'route-09',
      outcome: 'completed',
      merged: 3,
      preview: longSecretText,
    },
    {
      scopeKind: 'standalone',
      sessionId: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.standalone-1',
      title: 'Standalone Cleanup',
      outcome: 'completed',
      preview: 'All checks green and shared doc updated cleanly.',
    },
  ]);

  assert.equal(isCaptainWatchEventsEnvelope(envelope), true);
  assert.equal(isSyntheticUserEnvelopeMessage({ role: 'user', text: envelope }), true);

  const sysParsed = parseSystemEnvelopes(envelope);
  assert.equal(sysParsed.envelopes.length, 1);
  assert.equal(sysParsed.envelopes[0]?.tagName, 'pier-captain-watch-events');
  assert.equal(sysParsed.envelopes[0]?.kind, 'events');

  const watchParsed = parseCaptainWatchEventsEnvelope(envelope);
  assert.equal(watchParsed.isWatchEvents, true);
  assert.equal(watchParsed.items.length, 2);
  assert.equal(watchParsed.items[0]?.scopeKind, 'matter_lead');
  assert.equal(watchParsed.items[0]?.merged, 3);
  assert.equal(watchParsed.items[0]?.routeId, 'route-09');
  assert.equal(watchParsed.items[1]?.scopeKind, 'standalone');
  for (const item of watchParsed.items) {
    assert.ok((item.preview ?? '').length <= MAX_WATCH_EVENT_PREVIEW_CHARS);
  }

  // Must NEVER close an open inbox card when <pier-captain-watch-events> arrives
  const now = new Date().toISOString();
  const openCard: CaptainInboxItem = {
    id: 'item-1',
    captainId: 'cap-1',
    ownerId: 'admin',
    matterId: 'matter-01',
    matterTitle: 'Release Checklist',
    sessionId: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa.captain',
    sourceTurnId: 'turn-orig',
    bucket: 'action_needed',
    priority: 'high',
    state: 'open',
    summary: 'Approve release plan?',
    question: 'Approve release plan?',
    whyNeedsUser: 'Awaiting owner confirmation.',
    evidence: [],
    options: [],
    createdAt: '2027-01-01T00:00:00.000Z',
    updatedAt: '2027-01-01T00:00:00.000Z',
    version: 1,
  };
  const resolution = evaluateOpenItemExternalResolution({
    item: openCard,
    detail: {
      session: {
        id: openCard.sessionId,
        agent: 'codex',
        nativeId: 'captain',
        title: 'Captain',
        cwd: '/tmp',
        updatedAt: now,
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' },
      acceptsImages: false,
      messages: [{ id: 'm-env', role: 'user', text: envelope, at: now, turnId: 't-env' }],
      turns: [{ id: 't-env', status: 'completed' }],
    },
  });
  assert.equal(resolution, undefined);
});

test('CaptainScope backward compatibility and standalone evaluation defaults & guards', () => {
  const legacyRaw = {
    kind: 'all',
    includeDescendants: true,
    excludeGroupIds: ['m-muted'],
  };
  const parsed = captainScopeSchema.parse(legacyRaw);
  const normalized = normalizeCaptainScope(parsed as CaptainScope);
  assert.equal(normalized.watchStandaloneSessions, true);
  assert.deepEqual(normalized.excludeSessionIds, []);

  assert.deepEqual(evaluateStandaloneSessionScope(normalized, 'codex.a.s1', false), {
    allowed: true,
    muted: false,
  });
  assert.equal(
    evaluateStandaloneSessionScope(
      { ...normalized, excludeSessionIds: ['codex.a.s1'] },
      'codex.a.s1',
      false,
    ).reason,
    'session_muted',
  );
  assert.equal(
    evaluateStandaloneSessionScope(
      { ...normalized, watchStandaloneSessions: false },
      'codex.a.s1',
      false,
    ).reason,
    'standalone_disabled',
  );
  assert.equal(
    evaluateStandaloneSessionScope(
      { ...normalized, kind: 'groups', groupIds: ['m-1'] },
      'codex.a.s1',
      false,
    ).reason,
    'groups_only',
  );
  assert.equal(evaluateStandaloneSessionScope(normalized, 'codex.a.s1', true).reason, 'corrupted');
});

async function runDualDbWatchSuite(backend: 'sqlite' | 'postgres') {
  const dir = await mkdtemp(join(tmpdir(), `pier-captain-watch-dual-${backend}-`));
  const pglite = backend === 'postgres' ? new PGlite() : undefined;
  if (pglite) await pglite.waitReady;

  const adapter = new TriageTestAdapter();
  const leadA = adapter.addSession('Matter A Lead', dir);
  const leadB = adapter.addSession('Matter B Lead', dir);
  const standaloneA = adapter.addSession('Standalone Session A', dir);

  let hub = await startCaptainV2Hub({
    dir,
    adapter,
    pglite,
    captainOptions: { watchCallbacks: { debounceMs: 60 } },
  });

  try {
    // 1. Verify Migration v7 applied symmetrically on SQLite and Postgres
    await verifyMigrationV7Applied(backend, dir, pglite);
    const directStore = await openCaptainStoreForBackend(backend, dir, pglite);

    const catalog = (
      (
        await hub.app.inject({ method: 'GET', url: '/api/sessions', headers: hub.adminHeaders })
      ).json() as { sessions: Array<{ id: string; nativeId: string }> }
    ).sessions;
    const leadAPub = catalog.find((s) => s.nativeId === leadA.id)!.id;
    const leadBPub = catalog.find((s) => s.nativeId === leadB.id)!.id;
    const standaloneAPub = catalog.find((s) => s.nativeId === standaloneA.id)!.id;

    const matterAId = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: hub.adminHeaders,
          payload: { title: 'Matter A', summary: 'First matter', coordinatorSessionId: leadAPub },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const matterBId = (
      (
        await hub.app.inject({
          method: 'POST',
          url: '/api/matters/bootstrap',
          headers: hub.adminHeaders,
          payload: { title: 'Matter B', summary: 'Second matter', coordinatorSessionId: leadBPub },
        })
      ).json() as { matter: { id: string } }
    ).matter.id;

    const startRes = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: hub.adminHeaders,
      payload: {
        id: 'cap-dual',
        name: 'Dual DB Captain',
        agent: 'codex',
        cwd: dir,
        requestId: randomUUID(),
        scope: {
          kind: 'all',
          includeDescendants: true,
          excludeGroupIds: [],
          watchStandaloneSessions: true,
          excludeSessionIds: ['codex.muted.demo'],
        },
      },
    });
    assert.equal(startRes.statusCode, 200, startRes.body);
    const capSessionId = (startRes.json() as { sessionId: string }).sessionId;
    const capNativeId = capSessionId.slice(V2_TEST_SOURCE.length + 1);

    // Scope round-trip persistence check
    const loadedCap = await directStore.getCaptainById('cap-dual');
    assert.ok(loadedCap);
    assert.equal(loadedCap.scope.watchStandaloneSessions, true);
    assert.deepEqual(loadedCap.scope.excludeSessionIds, ['codex.muted.demo']);

    // 2. Route watch store operations: arm, sibling baseline refresh, claim COALESCE vs replace, settle
    const { route: r1 } = await directStore.createRoute({
      id: randomUUID(),
      captainId: 'cap-dual',
      generation: 1,
      sourceTurnId: 'src-1',
      itemKey: 'item-1',
      intentRef: 'intent-1',
      requestId: randomUUID(),
      action: 'dispatch_existing',
      state: 'delivered',
      targetMatterId: matterAId,
      targetSessionId: leadAPub,
    });
    const { route: r2 } = await directStore.createRoute({
      id: randomUUID(),
      captainId: 'cap-dual',
      generation: 1,
      sourceTurnId: 'src-2',
      itemKey: 'item-2',
      intentRef: 'intent-2',
      requestId: randomUUID(),
      action: 'dispatch_existing',
      state: 'delivered',
      targetMatterId: matterAId,
      targetSessionId: leadAPub,
    });
    const mergeKeyA = buildRouteWatchMergeKey('cap-dual', matterAId);
    const t1 = '2027-01-01T10:00:00.000Z';
    const t2 = '2027-01-01T10:01:00.000Z';
    await directStore.armRouteWatch({
      routeId: r1.id,
      watchMergeKey: mergeKeyA,
      watchBaselineAt: t1,
      watchBaselineTurnId: 'base-1',
    });
    await directStore.armRouteWatch({
      routeId: r2.id,
      watchMergeKey: mergeKeyA,
      watchBaselineAt: t2,
      watchBaselineTurnId: 'base-2',
    });

    const watchingA = await directStore.listWatchingRoutes({
      captainId: 'cap-dual',
      targetMatterId: matterAId,
    });
    assert.equal(watchingA.length, 2);
    assert.equal(watchingA[0]?.watchBaselineAt, t2, 'sibling route baseline must refresh');
    assert.equal(watchingA[1]?.watchBaselineAt, t2);

    const reqFirst = `cb-${randomUUID()}`;
    const claimed1 = await directStore.claimWatchingRoutesCallback({
      routeIds: [r1.id, r2.id],
      callbackRequestId: reqFirst,
    });
    assert.equal(claimed1.length, 2);
    assert.equal(claimed1[0]?.callbackRequestId, reqFirst);

    // Without forceReplaceRequestId, COALESCE preserves existing callbackRequestId
    const claimedKeep = await directStore.claimWatchingRoutesCallback({
      routeIds: [r1.id],
      callbackRequestId: `cb-other-${randomUUID()}`,
    });
    assert.equal(claimedKeep[0]?.callbackRequestId, reqFirst);

    // Watch cursor store operations: upsert, claim pending, list pending, settle
    const cursorReq = `cur-${randomUUID()}`;
    const pendingCursor = await directStore.claimWatchCursorPending({
      captainId: 'cap-dual',
      sessionId: standaloneAPub,
      scopeKind: 'standalone',
      callbackRequestId: cursorReq,
      outcome: 'completed',
    });
    assert.equal(pendingCursor.pendingCallbackRequestId, cursorReq);
    const pendingList = await directStore.listWatchCursors({
      captainId: 'cap-dual',
      onlyPending: true,
    });
    assert.equal(
      pendingList.some((c) => c.sessionId === standaloneAPub),
      true,
    );

    await directStore.settleWatchCursor({
      captainId: 'cap-dual',
      sessionId: standaloneAPub,
      scopeKind: 'standalone',
      lastNotifiedTurnId: 'turn-pre',
      lastNotifiedAt: '2027-01-01T10:02:00.000Z',
    });
    const settledCur = await directStore.getWatchCursor('cap-dual', standaloneAPub);
    assert.equal(settledCur?.pendingCallbackRequestId, undefined);
    assert.equal(settledCur?.lastNotifiedTurnId, 'turn-pre');

    // 3. Simulate pre-completed Journal operation for Matter A routes BEFORE restart -> 0 duplicate wakeup
    const preCompletedReqId = randomUUID();
    const sendPreRes = await hub.app.inject({
      method: 'POST',
      url: `/api/sessions/${encodeURIComponent(capSessionId)}/messages`,
      headers: hub.adminHeaders,
      payload: { text: 'pre-completed-probe', requestId: preCompletedReqId },
    });
    assert.equal(sendPreRes.statusCode, 200, sendPreRes.body);

    await directStore.claimWatchingRoutesCallback({
      routeIds: [r1.id, r2.id],
      callbackRequestId: preCompletedReqId,
      forceReplaceRequestId: true,
    });

    // Also arm 2 watching routes for Matter B (no callbackRequestId yet) + complete Matter B & Standalone A during downtime
    const { route: b1 } = await directStore.createRoute({
      id: randomUUID(),
      captainId: 'cap-dual',
      generation: 1,
      sourceTurnId: 'src-b1',
      itemKey: 'item-b1',
      intentRef: 'intent-b1',
      requestId: randomUUID(),
      action: 'dispatch_existing',
      state: 'delivered',
      targetMatterId: matterBId,
      targetSessionId: leadBPub,
    });
    const { route: b2 } = await directStore.createRoute({
      id: randomUUID(),
      captainId: 'cap-dual',
      generation: 1,
      sourceTurnId: 'src-b2',
      itemKey: 'item-b2',
      intentRef: 'intent-b2',
      requestId: randomUUID(),
      action: 'dispatch_existing',
      state: 'delivered',
      targetMatterId: matterBId,
      targetSessionId: leadBPub,
    });
    const mergeKeyB = buildRouteWatchMergeKey('cap-dual', matterBId);
    const baselineBeforeDowntime = new Date(Date.now() - 2_000).toISOString();
    await directStore.armRouteWatch({
      routeId: b1.id,
      watchMergeKey: mergeKeyB,
      watchBaselineAt: baselineBeforeDowntime,
      watchBaselineTurnId: 'b-base',
    });
    await directStore.armRouteWatch({
      routeId: b2.id,
      watchMergeKey: mergeKeyB,
      watchBaselineAt: baselineBeforeDowntime,
      watchBaselineTurnId: 'b-base',
    });

    // Close Hub #1 (simulate daemon downtime), then complete turns on Lead B and Standalone A
    const sentBeforeRestart = adapter.sentFor(capNativeId).length;
    await hub.close();
    await directStore.close();

    adapter.completeTurn(
      leadB.id,
      'Matter B final deliverable ready after downtime.',
      'turn-b-done',
    );
    adapter.completeTurn(
      standaloneA.id,
      'Standalone A finished background report during downtime.',
      'turn-sa-done',
    );

    // Boot brand-new Daemon instance #2 against same DB/dir -> startup reconciliation runs automatically
    hub = await startCaptainV2Hub({
      dir,
      adapter,
      pglite,
      captainOptions: { watchCallbacks: { debounceMs: 60 } },
    });

    const watchEnv = await waitForCondition(async () => {
      const newMessages = adapter.sentFor(capNativeId).slice(sentBeforeRestart);
      return newMessages.find((m) => isCaptainWatchEventsEnvelope(m));
    });
    await new Promise((r) => setTimeout(r, 150));
    const newMessages = adapter.sentFor(capNativeId).slice(sentBeforeRestart);
    const watchEnvelopes = newMessages.filter((m) => isCaptainWatchEventsEnvelope(m));
    assert.equal(
      watchEnvelopes.length,
      1,
      `Expected exactly 1 batched startup wakeup on ${backend}, got ${watchEnvelopes.length}`,
    );

    const parsedEnv = parseCaptainWatchEventsEnvelope(watchEnv);
    // Matter A was already completed in Journal -> MUST NOT appear in startup wakeup
    assert.equal(
      parsedEnv.items.some((i) => i.matterId === matterAId),
      false,
      'Already-completed callbackRequestId must not re-wake Captain',
    );
    const itemB = parsedEnv.items.find((i) => i.matterId === matterBId);
    assert.ok(itemB, 'Matter B downtime completion must wake Captain');
    assert.equal(itemB.scopeKind, 'matter_lead');
    assert.equal(itemB.outcome, 'completed');
    assert.equal(itemB.merged, 2);
    assert.equal(itemB.routeId, b2.id);

    const itemSA = parsedEnv.items.find((i) => i.sessionId === standaloneAPub);
    assert.ok(itemSA, 'Unread standalone session downtime completion must wake Captain');
    assert.equal(itemSA.scopeKind, 'standalone');
    assert.equal(itemSA.outcome, 'completed');

    // Verify Matter A & Matter B routes are all settled in DB
    const verifyStore = await openCaptainStoreForBackend(backend, dir, pglite);
    assert.equal((await verifyStore.listWatchingRoutes({ captainId: 'cap-dual' })).length, 0);
    const b1After = await verifyStore.getRoute(b1.id);
    const b2After = await verifyStore.getRoute(b2.id);
    assert.equal(b1After?.watchState, 'settled');
    assert.equal(b2After?.watchState, 'settled');
    assert.equal(b2After?.callbackOutcome, 'completed');
    const curSAAfter = await verifyStore.getWatchCursor('cap-dual', standaloneAPub);
    assert.equal(curSAAfter?.lastNotifiedTurnId, 'turn-sa-done');
    assert.equal(curSAAfter?.pendingCallbackRequestId, undefined);
    await verifyStore.close();

    // 4. Boot fresh Daemon instance #3 -> strictly 0 duplicate wakeups!
    const sentAfterRestart2 = adapter.sentFor(capNativeId).length;
    await hub.close();
    hub = await startCaptainV2Hub({
      dir,
      adapter,
      pglite,
      captainOptions: { watchCallbacks: { debounceMs: 60 } },
    });
    await new Promise((r) => setTimeout(r, 250));
    assert.equal(
      adapter.sentFor(capNativeId).length,
      sentAfterRestart2,
      `Second restart on ${backend} must emit 0 duplicate wakeups`,
    );
  } finally {
    await hub.close();
    if (pglite) await pglite.close();
    await rm(dir, { recursive: true, force: true });
  }
}

test('Dual-DB watch callback persistence & startup idempotent reconciliation (SQLite)', async () => {
  await runDualDbWatchSuite('sqlite');
});

test('Dual-DB watch callback persistence & startup idempotent reconciliation (PGlite/PostgreSQL)', async () => {
  await runDualDbWatchSuite('postgres');
});

test('409 send_in_progress busy retry reuses identical callbackRequestId & reconcileCaptainInflightRoutes arms watch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-captain-watch-retry-'));
  const store = new SqliteCaptainStore(dir);

  try {
    const captain = store.createCaptain({
      id: 'cap-retry',
      workspaceId: 'ws-retry',
      ownerId: 'admin',
      name: 'Retry Captain',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.r.captain',
      enabled: true,
      scope: { kind: 'all', includeDescendants: true, excludeGroupIds: [], isolatedGroupIds: [] },
    });

    const targetSessionId = 'codex.r.lead';
    const targetMatterId = 'matter-retry-1';
    const { route: inflightRoute } = store.createRoute({
      id: randomUUID(),
      captainId: captain.id,
      generation: 1,
      sourceTurnId: 'src-retry',
      itemKey: 'item-retry',
      intentRef: 'intent-retry',
      requestId: 'op-route-completed',
      action: 'dispatch_existing',
      state: 'dispatching',
      targetMatterId,
      targetSessionId,
    });

    const sendAttempts: Array<{ sessionId: string; requestId: string; text: string }> = [];
    const nowIso = new Date(Date.now() + 5_000).toISOString();

    const mockHost = {
      stateDir: dir,
      workspace: () => ({ id: 'ws-retry', name: 'ws-retry' }),
      log: () => {},
      readOperation: async (reqId: string) => {
        if (reqId === 'op-route-completed') {
          return {
            requestId: reqId,
            state: 'completed' as const,
            receipt: { sessionId: targetSessionId, turnId: 't-route' },
          };
        }
        return undefined;
      },
      readSessionTopology: async () =>
        new Map([
          [
            targetSessionId,
            {
              sessionId: targetSessionId,
              role: 'lead' as const,
              groupId: targetMatterId,
              groupTitle: 'Retry Matter',
              isManagedChild: false,
              ancestorGroupIds: [],
            },
          ],
        ]),
      readSessionReadCursors: async () => ({}),
      requestAs: async (_subject: unknown, req: { url: string }) => {
        if (req.url.startsWith(`/api/matters/${encodeURIComponent(targetMatterId)}`)) {
          return {
            matter: {
              id: targetMatterId,
              title: 'Retry Matter',
              coordinatorSessionId: targetSessionId,
            },
            delegations: [],
          };
        }
        if (req.url.startsWith(`/api/sessions/${encodeURIComponent(targetSessionId)}`)) {
          return {
            session: {
              id: targetSessionId,
              agent: 'codex',
              nativeId: 'lead',
              title: 'Retry Lead',
              cwd: dir,
              updatedAt: nowIso,
              activity: { state: 'idle' },
            },
            access: { mode: 'reply' },
            acceptsImages: false,
            messages: [
              {
                id: 'm-done',
                role: 'assistant',
                text: 'Retry lead finished all tasks cleanly.',
                at: nowIso,
                turnId: 'turn-retry-done',
              },
            ],
            turns: [{ id: 'turn-retry-done', status: 'completed' }],
          };
        }
        if (req.url === '/api/sessions') {
          return { sessions: [] };
        }
        return {};
      },
      sendSystemMessage: async (sessionId: string, text: string, requestId: string) => {
        sendAttempts.push({ sessionId, requestId, text });
        if (sendAttempts.length <= 2) {
          throw new PierError('send_in_progress', 'Captain is currently busy', 409);
        }
        return { sessionId, turnId: 'cap-turn-1', requestId };
      },
    } as unknown as PierPluginServerHost;

    const exclusions = new CaptainCaptureExclusions(mockHost, store);
    const coordinator = new CaptainWatchCallbackCoordinator({
      host: mockHost,
      store,
      exclusions,
      options: {
        debounceMs: 20,
        busyRetryInitialMs: 25,
        busyRetryMaxMs: 50,
        busyRetryMaxAttempts: 4,
      },
    });

    try {
      // 1. reconcileCaptainInflightRoutes must auto-arm recovered delivered route
      const recon = await reconcileCaptainInflightRoutes(mockHost, store);
      assert.equal(recon.reconciled, 1);
      const armed = store.getRoute(inflightRoute.id);
      assert.equal(armed?.watchState, 'watching');

      // 2. Trigger completion -> first 2 attempts hit 409 send_in_progress, 3rd succeeds with SAME requestId
      await coordinator.onCollectorEvent({
        cursor: 1,
        type: 'turn.completed',
        sessionId: targetSessionId,
        agent: 'codex',
        observedAt: nowIso,
        source: 'native',
        turnId: 'turn-retry-done',
      });

      const deadline = Date.now() + 2_000;
      while (Date.now() < deadline && sendAttempts.length < 3) {
        await new Promise((r) => setTimeout(r, 25));
      }
      await new Promise((r) => setTimeout(r, 60));

      assert.equal(sendAttempts.length, 3, 'Should attempt twice with 409 and succeed on 3rd');
      assert.equal(sendAttempts[0]?.sessionId, captain.sessionId);
      assert.equal(
        sendAttempts[0]?.requestId,
        sendAttempts[1]?.requestId,
        'Retry #1 must reuse identical callbackRequestId',
      );
      assert.equal(
        sendAttempts[1]?.requestId,
        sendAttempts[2]?.requestId,
        'Retry #2 must reuse identical callbackRequestId',
      );

      const settledRoute = store.getRoute(inflightRoute.id);
      assert.equal(settledRoute?.watchState, 'settled');
      assert.equal(settledRoute?.callbackOutcome, 'completed');
      assert.equal(settledRoute?.callbackRequestId, sendAttempts[0]?.requestId);
    } finally {
      coordinator.close();
    }
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('Startup watch reconciliation skips stale cold sessions, fetches workspace once per batch, and stops cleanly on close()', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-cap-watch-startup-guard-'));
  const store = new SqliteCaptainStore(dir);
  try {
    const oldCaptainCreatedAt = new Date(Date.now() - 24 * 60 * 60_000).toISOString();
    const staleAt = new Date(Date.now() - 2 * 60 * 60_000).toISOString();
    const recentAt = new Date(Date.now() - 30_000).toISOString();
    const captain = store.createCaptain({
      id: 'cap-startup-guard',
      workspaceId: 'ws-guard',
      ownerId: 'admin',
      name: '冷启守卫船长',
      agent: 'codex',
      cwd: dir,
      sessionId: 'codex.dev.cap-startup-guard',
    });
    // Backdate captain.created_at so stale sessions (2h ago) are still newer than captain.createdAt.
    const rawDb = new DatabaseSync(join(dir, 'plugins', 'captain', 'captain.sqlite'));
    rawDb
      .prepare('UPDATE captains SET created_at = ? WHERE id = ?')
      .run(oldCaptainCreatedAt, captain.id);
    rawDb.close();

    const staleSessions = Array.from({ length: 50 }, (_, idx) => ({
      id: `codex.dev.stale-${idx}`,
      title: `历史会话 ${idx}`,
      updatedAt: staleAt,
      archived: false,
      visibility: 'visible',
    }));
    const recentLeads = [
      { id: 'codex.dev.lead-a', matterId: 'm-a', title: '事项 A' },
      { id: 'codex.dev.lead-b', matterId: 'm-b', title: '事项 B' },
      { id: 'codex.dev.lead-c', matterId: 'm-c', title: '事项 C' },
    ];
    const allSessions = [
      ...staleSessions,
      ...recentLeads.map((l) => ({
        id: l.id,
        title: `${l.title}主控`,
        updatedAt: recentAt,
        archived: false,
        visibility: 'visible',
      })),
    ];

    let workspaceReads = 0;
    const sessionDetailReads: string[] = [];
    const sentToCaptain: string[] = [];

    const mockHost = {
      stateDir: dir,
      workspace: () => ({ id: 'ws-guard', sessionGroupingPluginId: 'matters' }),
      readOperation: async () => undefined,
      readSessionTopology: async () =>
        new Map(
          recentLeads.map((l) => [
            l.id,
            {
              groupId: l.matterId,
              groupTitle: l.title,
              role: 'lead',
              isManagedChild: false,
              ancestorGroupIds: [],
            },
          ]),
        ),
      readSessionReadCursors: async () => new Map(),
      requestAs: async (_subject: unknown, req: { url: string }) => {
        if (req.url === '/api/sessions') return { sessions: allSessions };
        if (req.url.startsWith('/api/matters/workspace')) {
          workspaceReads += 1;
          return {
            matters: recentLeads.map((l) => ({ id: l.matterId, title: l.title })),
            bindings: recentLeads.map((l) => ({
              matterId: l.matterId,
              sessionId: l.id,
              role: 'coordinator',
              focused: true,
              workState: 'active',
            })),
            delegations: [],
          };
        }
        if (req.url.startsWith('/api/sessions/')) {
          const sid = decodeURIComponent(req.url.slice('/api/sessions/'.length).split('?')[0]!);
          sessionDetailReads.push(sid);
          return {
            session: { id: sid, title: sid, activity: { state: 'idle' }, updatedAt: recentAt },
            turns: [{ id: `t-${sid}`, status: 'completed' }],
            messages: [
              {
                id: `m-${sid}`,
                role: 'assistant',
                turnId: `t-${sid}`,
                text: `已完成 ${sid}`,
                at: recentAt,
              },
            ],
          };
        }
        return {};
      },
      sendSystemMessage: async (_sid: string, text: string) => {
        sentToCaptain.push(text);
        return { requestId: 'req-ok' };
      },
    } as unknown as PierPluginServerHost;

    const exclusions = new CaptainCaptureExclusions(mockHost, store);
    const coordinator = new CaptainWatchCallbackCoordinator({
      host: mockHost,
      store,
      exclusions,
      options: { debounceMs: 10 },
    });

    const summary = await coordinator.reconcileOnStartup();
    assert.equal(summary.checkedCaptains, 1);
    assert.equal(summary.wokenCaptains, 1);
    assert.equal(
      workspaceReads,
      1,
      `Must fetch /api/matters/workspace at most once per batch, got ${workspaceReads}`,
    );
    assert.deepEqual(
      sessionDetailReads.sort(),
      recentLeads.map((l) => l.id).sort(),
      'Stale historical sessions older than 15m cold catch-up window must not be scanned',
    );
    assert.equal(sentToCaptain.length, 1);
    assert.ok(sentToCaptain[0]?.includes('事项 A') && sentToCaptain[0]?.includes('事项 C'));

    // After close(), reconcileOnStartup must make 0 host requests.
    const readsBeforeClose = sessionDetailReads.length;
    const wsReadsBeforeClose = workspaceReads;
    coordinator.close();
    const afterClose = await coordinator.reconcileOnStartup();
    assert.equal(afterClose.checkedCaptains, 0);
    assert.equal(sessionDetailReads.length, readsBeforeClose);
    assert.equal(workspaceReads, wsReadsBeforeClose);
  } finally {
    store.close();
    await rm(dir, { recursive: true, force: true });
  }
});
