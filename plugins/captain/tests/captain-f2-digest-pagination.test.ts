import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import type { CaptainBootstrapResponse } from '../src/model.ts';
import { PostgresCaptainStore, SqliteCaptainStore, type CaptainStore } from '../src/index.ts';
import { executeCaptainSelfHandover } from '../src/service-self-handover.ts';
import {
  createPgliteContext,
  startCaptainV2Hub,
  TriageTestAdapter,
  V2_TEST_SOURCE,
} from './helpers.ts';
import type { PierPluginServerHost } from '../../../packages/core/src/plugin.ts';

for (const driver of ['sqlite', 'postgres'] as const) {
  test(`[${driver}] Track F2 P2-2: restricted user bootstrap paginates >1000 today digest entries without truncation`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-cap-f2-p22-${driver}-`));
    const adapter = new TriageTestAdapter();
    const visibleSession = adapter.addSession('Visible User Session', dir);
    const hiddenSession = adapter.addSession('Hidden Other Session', dir);
    const visibleSessionId = `${V2_TEST_SOURCE}.${visibleSession.id}`;
    const hiddenSessionId = `${V2_TEST_SOURCE}.${hiddenSession.id}`;
    const userToken = `user-token-${randomUUID()}`;

    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;

    const hub = await startCaptainV2Hub({
      dir,
      adapter,
      ...(pglite && { pglite }),
      policy: {
        resolvePrincipal(req) {
          if (req.headers.authorization === `Bearer ${userToken}`) {
            return { id: 'alice', role: 'user' };
          }
          return undefined;
        },
        authorizeSession(principal, _action, context) {
          if (principal.id === 'alice') {
            return context.sessionId === visibleSessionId;
          }
          return true;
        },
      },
    });
    t.after(async () => {
      await hub.close();
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    // Start an admin captain briefly (or read its workspaceId) to discover the live workspaceId.
    const startCap = await hub.app.inject({
      method: 'POST',
      url: '/api/plugins/captain/captains/start',
      headers: { ...hub.adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Workspace Probe', cwd: dir, agent: 'codex' }),
    });
    assert.equal(startCap.statusCode, 200, startCap.body);
    const workspaceId = (startCap.json() as { captain: { workspaceId: string } }).captain
      .workspaceId;

    let store: CaptainStore;
    if (driver === 'sqlite') {
      store = new SqliteCaptainStore(dir);
    } else {
      const pgStore = new PostgresCaptainStore(createPgliteContext(pglite!, 'public'));
      await pgStore.init();
      store = pgStore;
    }

    const cap = await store.createCaptain({
      workspaceId,
      ownerId: 'alice',
      id: 'cap-alice-p22',
      name: 'Alice Captain',
      agent: 'codex',
      cwd: dir,
      sessionId: visibleSessionId,
      generation: 1,
    });
    await store.createGeneration({
      captainId: cap.id,
      generation: 1,
      createRequestId: randomUUID(),
      sessionId: visibleSessionId,
      state: 'active',
      seededAt: new Date().toISOString(),
    });

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const baseMs = todayStart.getTime() + 60_000;

    // 1) Oldest entry (#0, will be at rank 1060 in DESC order -> well past the old 1000 limit!)
    await store.createDigestEntry({
      id: 'dig-0000-oldest-needslook',
      captainId: cap.id,
      ownerId: 'alice',
      sessionId: visibleSessionId,
      title: 'Oldest Needs Look',
      summary: 'Critical tail item past 1000',
      kind: 'progress',
      needsLook: true,
      createdAt: new Date(baseMs).toISOString(),
    });

    // 2) 100 visible entries that will be marked seen (plus 700 visible unseen + 259 hidden unseen)
    for (let i = 1; i <= 100; i += 1) {
      await store.createDigestEntry({
        id: `dig-seen-${String(i).padStart(4, '0')}`,
        captainId: cap.id,
        ownerId: 'alice',
        sessionId: visibleSessionId,
        title: `Seen ${i}`,
        summary: `Seen summary ${i}`,
        kind: 'progress',
        needsLook: false,
        createdAt: new Date(baseMs + i * 1000).toISOString(),
      });
    }
    // Mark those 100 seen (and temporarily also oldest, then reset oldest to unseen cleanly)
    await store.markDigestEntriesSeen('alice', cap.id);
    // Insert oldest unseen needsLook entry right at baseMs + 500ms so it stays unseen AND at rank ~1060!
    await store.createDigestEntry({
      id: 'dig-0000b-tail-needslook',
      captainId: cap.id,
      ownerId: 'alice',
      sessionId: visibleSessionId,
      title: 'Tail Needs Look Unseen',
      summary: 'Tail unseen item beyond 1000',
      kind: 'progress',
      needsLook: true,
      createdAt: new Date(baseMs + 500).toISOString(),
    });

    // 3) 259 hidden entries (unauthorized session for alice)
    for (let i = 1; i <= 259; i += 1) {
      await store.createDigestEntry({
        id: `dig-hidden-${String(i).padStart(4, '0')}`,
        captainId: cap.id,
        ownerId: 'alice',
        sessionId: hiddenSessionId,
        title: `Hidden ${i}`,
        summary: `Hidden summary ${i}`,
        kind: 'progress',
        needsLook: true,
        createdAt: new Date(baseMs + (200 + i) * 1000).toISOString(),
      });
    }

    // 4) 700 visible unseen entries (newest)
    for (let i = 1; i <= 700; i += 1) {
      await store.createDigestEntry({
        id: `dig-vis-${String(i).padStart(4, '0')}`,
        captainId: cap.id,
        ownerId: 'alice',
        sessionId: visibleSessionId,
        title: `Visible ${i}`,
        summary: `Visible summary ${i}`,
        kind: 'progress',
        needsLook: false,
        createdAt: new Date(baseMs + (500 + i) * 1000).toISOString(),
      });
    }

    if (driver === 'sqlite') await store.close();

    // Total rows inserted today: 1 (dig-0000 seen) + 100 (seen) + 1 (tail unseen needsLook) + 259 (hidden) + 700 (visible unseen) = 1061 rows.
    // Authorized visible rows for alice: 1 + 100 + 1 + 700 = 802.
    // Authorized unseen rows for alice: 1 (tail) + 700 = 701.
    // Authorized needsLook (unseen) for alice: true (ONLY from dig-0000b-tail-needslook at rank 1060!).
    const res = await hub.app.inject({
      method: 'GET',
      url: `/api/plugins/captain/bootstrap?captainId=${cap.id}&digestSince=${encodeURIComponent(todayStart.toISOString())}&digestLimit=20`,
      headers: { authorization: `Bearer ${userToken}` },
    });
    assert.equal(res.statusCode, 200, res.body);
    const body = res.json() as CaptainBootstrapResponse;
    assert.equal(body.digest.todayCount, 802);
    assert.equal(body.digest.unseenCount, 701);
    assert.equal(body.digest.needsLook, true);
    assert.equal(body.digest.entries.length, 20);
    assert.equal(body.digest.hasMore, true);
    assert.equal(body.digest.entries[0]?.id, 'dig-vis-0700');
  });

  test(`[${driver}] Track F2 P1-3: stale abandoned pre-delivery starting generation does not deadlock new Captain handover`, async (t) => {
    const dir = await mkdtemp(join(tmpdir(), `pier-cap-f2-stale-${driver}-`));
    const pglite = driver === 'postgres' ? new PGlite() : undefined;
    if (pglite) await pglite.waitReady;

    let store: CaptainStore;
    if (driver === 'sqlite') {
      store = new SqliteCaptainStore(dir);
    } else {
      const pgStore = new PostgresCaptainStore(createPgliteContext(pglite!, 'public'));
      await pgStore.init();
      store = pgStore;
    }

    t.after(async () => {
      await store.close();
      await pglite?.close();
      await rm(dir, { recursive: true, force: true });
    });

    const cap = await store.createCaptain({
      workspaceId: 'ws-stale',
      ownerId: 'admin',
      id: 'cap-stale',
      name: 'Stale Test Captain',
      agent: 'codex',
      cwd: dir,
      sessionId: 'cap-stale-gen1',
      generation: 1,
    });
    await store.createGeneration({
      captainId: cap.id,
      generation: 1,
      createRequestId: randomUUID(),
      sessionId: 'cap-stale-gen1',
      state: 'active',
      seededAt: new Date().toISOString(),
    });

    // Simulate a Gen 2 `starting` row abandoned > 2 minutes ago before calling createSession.
    const abandonedReqId = randomUUID();
    await store.createGeneration({
      captainId: cap.id,
      generation: 2,
      createRequestId: abandonedReqId,
      state: 'starting',
    });
    const staleIso = new Date(Date.now() - 180_000).toISOString();
    if (driver === 'sqlite') {
      // Backdate updated_at/created_at directly on disk to simulate process crash 3 minutes ago.
      const { DatabaseSync } = await import('node:sqlite');
      const rawDb = new DatabaseSync((store as SqliteCaptainStore).dbPath);
      try {
        rawDb
          .prepare(
            'UPDATE captain_generations SET created_at = ?, updated_at = ? WHERE captain_id = ? AND generation = 2',
          )
          .run(staleIso, staleIso, cap.id);
      } finally {
        rawDb.close();
      }
    } else {
      await pglite!.query(
        'UPDATE pier_captain_generations SET created_at = $1, updated_at = $1 WHERE captain_id = $2 AND generation = 2',
        [staleIso, cap.id],
      );
    }

    const idleDetail = (sessionId: string) => ({
      session: {
        id: sessionId,
        agent: 'codex',
        nativeId: sessionId,
        title: sessionId,
        cwd: dir,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      },
      access: { mode: 'reply' as const },
      acceptsImages: false,
      messages: [],
      turns: [],
      approvals: [],
      pendingQuestions: [],
    });

    const host = {
      stateDir: dir,
      options: Object.freeze({}),
      workspace: () => ({ id: 'ws-stale', role: 'hub' as const }),
      listProviders: () => [],
      listRuntimeRoots: () => [],
      readOperation: async () => undefined,
      readSession: async (sessionId: string) => idleDetail(sessionId),
      requestAs: async () => idleDetail('cap-stale-gen1'),
      creationCapabilities: () => ({ pierMcp: true }),
      createSession: async () => ({
        nativeId: 'cap-stale-gen3',
        sessionId: 'cap-stale-gen3',
        turnId: 'turn-gen3',
      }),
      log: () => undefined,
    } as unknown as PierPluginServerHost;

    // A brand-new requestId recovers past the abandoned pre-delivery Gen 2 and commits Gen 3 cleanly!
    const res = await executeCaptainSelfHandover(
      { host, store },
      {
        captain: cap,
        mode: 'user_rest',
        subject: { id: 'admin', role: 'admin' },
        input: { requestId: randomUUID() },
      },
    );
    assert.ok(res);
    assert.equal(res.toGeneration, 3);
    assert.equal(res.toSessionId, 'cap-stale-gen3');
    const gens = await store.listGenerations(cap.id);
    assert.equal(gens.find((g) => g.generation === 2)?.state, 'failed');
    assert.equal(gens.find((g) => g.generation === 3)?.state, 'active');
  });
}
