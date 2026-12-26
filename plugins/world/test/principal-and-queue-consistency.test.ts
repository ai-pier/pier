import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import type { PierPluginServerHost, PluginPrincipal } from '@ai-pier/core/plugin';
import { WorldStore } from '../src/store-sqlite.ts';
import { WorldEngine } from '../src/world-engine.ts';

function makeSharedSession(queuedCount: number): Session {
  return {
    id: 'codex.src.shared-1',
    nativeId: 'shared-1',
    agent: 'codex',
    title: 'Shared Session',
    cwd: '/tmp/shared-workspace',
    updatedAt: '2026-12-27T01:00:00.000Z',
    lastCompletedAt: '2026-12-27T01:00:00.000Z',
    activity: { state: 'idle', queuedCount },
  } as Session;
}

test('E17 + P2-10②: World read cursors use only explicit principalId (never viewer inference or admin fallback) and queuedCount strictly mirrors daemon projection', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pier-world-e17-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const store = new WorldStore(dir);
  t.after(() => store.close());

  const cursorsByPrincipal = new Map<string, Record<string, string>>();
  const markCalls: Array<{ ids: readonly string[]; principalId?: string }> = [];
  let daemonQueuedCount = 0;

  const reqA = { principal: { id: 'user-a', role: 'user' as const } };
  const reqB = { principal: { id: 'user-b', role: 'user' as const } };

  const host = {
    stateDir: dir,
    options: {},
    listSessions: async () => ({ sessions: [makeSharedSession(daemonQueuedCount)], issues: [] }),
    listSessionsForRequest: async () => ({
      sessions: [makeSharedSession(daemonQueuedCount)],
      issues: [],
    }),
    listDevices: async () => [],
    getRequestPrincipal: (req: unknown): PluginPrincipal | undefined =>
      (req as { principal?: PluginPrincipal } | undefined)?.principal,
    readSessionReadCursors: async (opts?: { principalId?: string }) => {
      const key = opts?.principalId ?? 'admin';
      return { ...(cursorsByPrincipal.get(key) ?? {}) };
    },
    markSessionsRead: async (ids: readonly string[], opts?: { principalId?: string }) => {
      markCalls.push({ ids, principalId: opts?.principalId });
      const key = opts?.principalId ?? 'admin';
      const bucket = cursorsByPrincipal.get(key) ?? {};
      for (const id of ids) bucket[id] = '2026-12-27T02:00:00.000Z';
      cursorsByPrincipal.set(key, bucket);
      return { ...bucket };
    },
  } as unknown as PierPluginServerHost;

  const engine = new WorldEngine(store, host, { snapshotCacheMs: 200 });

  // 1) User A and User B alternately open World snapshots (viewer activity must NOT bind sender identity)
  const snapABefore = await engine.buildSnapshot(reqA);
  const snapBBefore = await engine.buildSnapshot(reqB);
  assert.equal(snapABefore.buildings[0]?.workers[0]?.unread, true);
  assert.equal(snapBBefore.buildings[0]?.workers[0]?.unread, true);

  // 2) Background event WITHOUT principalId must NEVER touch A, B, or admin read cursors
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.src.shared-1',
    requestId: 'req-bg-no-principal',
    phase: 'delivered',
    delivery: 'start',
    receipt: { nativeId: 'shared-1' },
  });
  assert.equal(markCalls.length, 0);
  assert.equal(cursorsByPrincipal.get('user-a'), undefined);
  assert.equal(cursorsByPrincipal.get('user-b'), undefined);
  assert.equal(cursorsByPrincipal.get('admin'), undefined);

  // 3) User A sends WITH explicit principalId='user-a' -> only user-a read cursor advances; user-b stays unread
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.src.shared-1',
    requestId: 'req-user-a-send',
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'start',
    receipt: { nativeId: 'shared-1' },
  });
  assert.equal(markCalls.length, 1);
  assert.equal(markCalls[0]?.principalId, 'user-a');
  assert.equal(cursorsByPrincipal.get('user-b'), undefined);
  assert.equal(cursorsByPrincipal.get('admin'), undefined);

  const snapAAfter = await engine.buildSnapshot(reqA);
  const snapBAfter = await engine.buildSnapshot(reqB);
  assert.equal(snapAAfter.buildings[0]?.workers[0]?.unread, undefined);
  assert.equal(snapBAfter.buildings[0]?.workers[0]?.unread, true);

  // 4) P2-10②: World queuedCount strictly equals Daemon projection (zero local +1/-1 drift)
  //    Even if duplicate delivery='queue' events arrive or daemon cancels the queue back to 0.
  daemonQueuedCount = 2;
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.src.shared-1',
    requestId: 'req-q-dup',
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'queue',
    receipt: { nativeId: 'shared-1', queued: true },
  });
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.src.shared-1',
    requestId: 'req-q-dup',
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'queue',
    receipt: { nativeId: 'shared-1', queued: true },
  });
  engine.handleHumanSendLifecycle({
    sessionId: 'codex.src.shared-1',
    requestId: 'req-q-extra',
    principalId: 'user-a',
    phase: 'delivered',
    delivery: 'queue',
    receipt: { nativeId: 'shared-1', queued: true },
  });
  // Feed deduped by requestId: 2 unique requestIds -> 2 feed items, not 3.
  const queueFeeds = store.listFeed('user-a', 20).filter((f) => f.kind === 'message_queued');
  assert.equal(queueFeeds.length, 2);

  // Snapshot queuedCount equals daemon projection (2), not local counter.
  const snapQ2 = await engine.buildSnapshot(reqA);
  assert.equal(snapQ2.buildings[0]?.workers[0]?.queuedCount, 2);
  assert.equal(snapQ2.totals.queuedMessages, 2);

  // Daemon cancels queue -> queuedCount drops immediately to 0 (no stale +1 drift).
  daemonQueuedCount = 0;
  engine.handleEvent({
    cursor: 10,
    type: 'session.updated',
    sessionId: 'codex.src.shared-1',
    agent: 'codex',
    source: 'native',
    observedAt: '2026-12-27T02:05:00.000Z',
  });
  const snapQ0 = await engine.buildSnapshot(reqA);
  assert.equal(snapQ0.buildings[0]?.workers[0]?.queuedCount, 0);
  assert.equal(snapQ0.totals.queuedMessages, 0);
});
