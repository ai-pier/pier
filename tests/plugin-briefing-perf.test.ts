import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Session } from '../packages/core/src/index.ts';
import type { PierPluginServerHost, PierSidePaneClient } from '../packages/core/src/plugin.ts';
import { createDefaultBriefingCoordinator } from '../plugins/briefing/src/model.ts';
import { BriefingService } from '../plugins/briefing/src/service.ts';
import { SqliteBriefingStore } from '../plugins/briefing/src/store-sqlite.ts';
import {
  clearBriefingClientCache,
  getBriefingClientCache,
  itemsCacheKey,
} from '../plugins/briefing/src/web/briefing-cache.ts';

function makeSession(id: string, title: string, archived = false): Session {
  const now = '2026-12-30T05:00:00.000Z';
  return {
    id,
    nativeId: id,
    title,
    agent: 'codex',
    cwd: '/tmp',
    createdAt: now,
    updatedAt: now,
    archived,
    activity: { state: 'idle', updatedAt: now },
  } as unknown as Session;
}

test('Track 105: Briefing server skips listSessionsForRequest for admin items and unbound admin status while preserving user isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-perf-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const sessions = [
    makeSession('sess-admin-1', 'Admin Session 1'),
    makeSession('sess-user-a', 'User A Session'),
    makeSession('sess-user-b', 'User B Session'),
  ];
  const ownerBySessionId = new Map<string, string>([
    ['sess-admin-1', 'admin'],
    ['sess-user-a', 'user-a'],
    ['sess-user-b', 'user-b'],
  ]);

  let listSessionsForRequestCalls = 0;
  let readSessionCalls = 0;

  const adminReq = { role: 'admin', id: 'admin' };
  const userAReq = { role: 'user', id: 'user-a' };

  const host = {
    getRequestPrincipal(req: unknown) {
      return req as { id: string; role: 'admin' | 'user' };
    },
    async authorizeResource() {
      return true;
    },
    async authorizeSession() {
      return true;
    },
    async listSessions() {
      return { sessions };
    },
    async listSessionsForRequest(req: unknown) {
      listSessionsForRequestCalls += 1;
      const principal = req as { id: string; role: 'admin' | 'user' };
      if (principal.role === 'user') {
        return {
          sessions: sessions.filter((s) => ownerBySessionId.get(s.id) === principal.id),
        };
      }
      return { sessions };
    },
    async readSession(sessionId: string) {
      readSessionCalls += 1;
      throw new Error(`missing session ${sessionId}`);
    },
    async readSessionTopologyOverview() {
      return {
        hasProvider: true,
        items: new Map([
          [
            'sess-admin-1',
            { groupId: 'g-admin', groupTitle: 'Admin Group', role: 'lead' as const },
          ],
          ['sess-user-a', { groupId: 'g-a', groupTitle: 'Group A', role: 'lead' as const }],
          ['sess-user-b', { groupId: 'g-b', groupTitle: 'Group B', role: 'lead' as const }],
        ]),
      };
    },
    onEvent() {
      return () => {};
    },
    registerAttentionProvider() {},
    notifyWorkspaceChange() {},
    log() {},
  } as unknown as PierPluginServerHost;

  const service = new BriefingService(host, store);
  t.after(() => service.close());

  // Seed items for admin and user-a
  await store.upsertItem({
    ownerId: 'admin',
    coordinatorId: '__global__',
    dedupeKey: 'k-admin',
    sessionId: 'sess-admin-1',
    sessionTitle: 'Admin Session 1',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'turn.completed',
    title: 'Admin item',
    summary: 'Need approval',
    triageStatus: 'triaged',
    suggestedOptions: [],
  });
  await store.upsertItem({
    ownerId: 'user-a',
    coordinatorId: '__global__',
    dedupeKey: 'k-user-a-own',
    sessionId: 'sess-user-a',
    sessionTitle: 'User A Session',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'turn.completed',
    title: 'User A item',
    summary: 'Own session',
    triageStatus: 'triaged',
    suggestedOptions: [],
  });
  await store.upsertItem({
    ownerId: 'user-a',
    coordinatorId: '__global__',
    dedupeKey: 'k-user-b-leaked',
    sessionId: 'sess-user-b',
    sessionTitle: 'User B Session',
    source: 'lead_inbox',
    bucket: 'action_needed',
    priority: 'urgent',
    reason: 'turn.completed',
    title: 'User B item',
    summary: 'Must be hidden from user-a',
    triageStatus: 'triaged',
    suggestedOptions: [],
  });

  // 1. Admin listItems -> 0 listSessionsForRequest calls
  listSessionsForRequestCalls = 0;
  const adminItems = await service.listItems(adminReq, { limit: 50 });
  assert.equal(adminItems.length, 1);
  assert.equal(
    listSessionsForRequestCalls,
    0,
    'Admin listItems must NOT call listSessionsForRequest',
  );

  // 2. Admin getStatus with no bound coordinator -> 0 listSessionsForRequest calls
  listSessionsForRequestCalls = 0;
  const unboundStatus = await service.getStatus(adminReq);
  assert.equal(unboundStatus.coordinators.length, 0);
  assert.equal(
    listSessionsForRequestCalls,
    0,
    'Admin getStatus with no bound coordinator must NOT call listSessionsForRequest',
  );
  assert.equal(unboundStatus.availableGroups.length, 3);

  // 3. Multi-tenant user-a still calls listSessionsForRequest and strictly filters items & groups
  listSessionsForRequestCalls = 0;
  const userAItems = await service.listItems(userAReq, { limit: 50 });
  assert.equal(listSessionsForRequestCalls, 1);
  assert.deepEqual(
    userAItems.map((i) => i.sessionId),
    ['sess-user-a'],
    'Multi-tenant user-a must only see items for their own sessions',
  );

  listSessionsForRequestCalls = 0;
  const userAStatus = await service.getStatus(userAReq);
  assert.equal(listSessionsForRequestCalls, 1);
  assert.deepEqual(
    userAStatus.availableGroups.map((g) => g.id),
    ['g-a'],
    'Multi-tenant user-a availableGroups must be restricted to visible unarchived sessions',
  );

  // 4. Two coordinators pointing to the same deleted session deduplicate readSession fallback per request
  const nowIso = '2026-12-30T05:00:00.000Z';
  await store.saveCoordinator({
    ...createDefaultBriefingCoordinator({ id: 'coord-1', ownerId: 'admin', nowIso }),
    coordinatorSessionId: 'deleted-sess',
  });
  await store.saveCoordinator({
    ...createDefaultBriefingCoordinator({ id: 'coord-2', ownerId: 'admin', nowIso }),
    coordinatorSessionId: 'deleted-sess',
  });
  readSessionCalls = 0;
  listSessionsForRequestCalls = 0;
  const boundStatus = await service.getStatus(adminReq);
  assert.equal(boundStatus.coordinators.length, 2);
  assert.equal(listSessionsForRequestCalls, 1);
  assert.equal(
    readSessionCalls,
    1,
    'Duplicate coordinatorSessionId lookups in one /status request must deduplicate readSession fallback',
  );
});

test('Track 105: Briefing Web per-client WeakMap cache isolates separate PierSidePaneClient instances', () => {
  const clientA = { request: async () => ({}) } as unknown as PierSidePaneClient;
  const clientB = { request: async () => ({}) } as unknown as PierSidePaneClient;

  const cacheA = getBriefingClientCache(clientA);
  cacheA.selectedCoordId = 'coord-a';
  cacheA.itemsByKey.set(itemsCacheKey('pending', 'coord-a'), [{ id: 'item-a' } as never]);

  const cacheB = getBriefingClientCache(clientB);
  assert.equal(cacheB.selectedCoordId, null);
  assert.equal(cacheB.itemsByKey.size, 0);

  clearBriefingClientCache(clientA);
  assert.equal(getBriefingClientCache(clientA).selectedCoordId, null);
});
