import assert from 'node:assert/strict';
import test from 'node:test';
import type { Session } from '@ai-pier/core';
import { selectHotStandaloneSessions } from '../src/web/standalone-hot.ts';

const NOW = Date.parse('2026-12-24T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function makeSession(
  id: string,
  offsetMs: number,
  opts?: {
    state?: Session['activity']['state'];
    archived?: boolean;
    recencyOffsetMs?: number;
  },
): Session {
  return {
    id,
    nativeId: id,
    agent: 'codex',
    title: id,
    cwd: '/tmp/work',
    updatedAt: new Date(NOW - offsetMs).toISOString(),
    ...(opts?.recencyOffsetMs !== undefined && {
      recencyAt: new Date(NOW - opts.recencyOffsetMs).toISOString(),
    }),
    archived: opts?.archived,
    activity: { state: opts?.state ?? 'idle' },
  };
}

test('selectHotStandaloneSessions pins first, retains live sessions, caps recent 24h to 5, and sorts unpinned strictly by recencyAt', () => {
  const sessions = [
    makeSession('s-archived', 1_000, { archived: true }),
    makeSession('s-archived-running', 2_000, {
      archived: true,
      state: 'running',
      recencyOffsetMs: 2 * HOUR,
    }),
    makeSession('s-stale-pinned-1', 5 * DAY),
    makeSession('s-stale-pinned-2', 8 * DAY),
    makeSession('s-stale-cold', 3 * DAY),
    makeSession('s-attention', 30_000, { state: 'waiting-approval', recencyOffsetMs: 90 * 60_000 }),
    makeSession('s-recent-1', 1 * HOUR, { recencyOffsetMs: 1 * HOUR }),
    makeSession('s-recent-2', 2 * HOUR),
    makeSession('s-recent-3', 3 * HOUR),
  ];

  const result = selectHotStandaloneSessions({
    standaloneSessions: sessions,
    pinnedIds: ['s-stale-pinned-2', 's-stale-pinned-1'],
    needsHumanSessionIds: new Set(),
    nowMs: NOW,
  });

  // 2 pinned (exact pin order) + 3 unpinned (1 attention + 1 running + 1 recent slot)
  // Unpinned rows stay strictly ordered by recencyAt DESC (s-recent-1 @1h > s-attention @1.5h > s-archived-running @2h)
  // so running/attention states never jump ahead of a more recently started turn!
  assert.deepEqual(
    result.hotSessions.map((s) => s.id),
    ['s-stale-pinned-2', 's-stale-pinned-1', 's-recent-1', 's-attention', 's-archived-running'],
  );
  // Effectively archived idle session excluded; all other 8 counted
  assert.equal(result.totalActiveCount, 8);
  assert.equal(result.attentionCount, 1);
  assert.equal(result.runningCount, 1);
  assert.equal(result.containsSelected, false);
});

test('selectHotStandaloneSessions never clips pinned/running past maxCount and keeps order stable across running/idle transitions', () => {
  const sessions = [
    makeSession('p1', 10 * DAY),
    makeSession('p2', 9 * DAY),
    makeSession('p3', 8 * DAY),
    makeSession('r1', 1_000, { state: 'running', recencyOffsetMs: 30_000 }),
    makeSession('r2', 5_000, { state: 'running', recencyOffsetMs: 10_000 }),
    makeSession('r3', 20_000, { state: 'running', recencyOffsetMs: 20_000 }),
    makeSession('recent', 1_000),
    makeSession('stale-selected', 4 * DAY),
  ];

  // Must-show has 6 items (> maxCount=5): all 6 kept, unpinned sorted by recencyAt DESC (r2 > r3 > r1),
  // even though r1 has the newest updatedAt! Stale-selected appended cleanly at end.
  const overflow = selectHotStandaloneSessions({
    standaloneSessions: sessions,
    pinnedIds: ['p1', 'p2', 'p3'],
    needsHumanSessionIds: new Set(),
    selectedSessionId: 'stale-selected',
    nowMs: NOW,
  });
  assert.deepEqual(
    overflow.hotSessions.map((s) => s.id),
    ['p1', 'p2', 'p3', 'r2', 'r3', 'r1', 'stale-selected'],
  );
  assert.equal(overflow.containsSelected, true);

  // Clicking an already-visible recent row keeps its original recencyAt slot (no jumping to #1)
  const recentOnly = [
    makeSession('rec-1', 1 * HOUR),
    makeSession('rec-2', 2 * HOUR),
    makeSession('rec-3', 3 * HOUR),
  ];
  const stable = selectHotStandaloneSessions({
    standaloneSessions: recentOnly,
    needsHumanSessionIds: new Set(),
    selectedSessionId: 'rec-3',
    nowMs: NOW,
  });
  assert.deepEqual(
    stable.hotSessions.map((s) => s.id),
    ['rec-1', 'rec-2', 'rec-3'],
  );
  assert.equal(stable.containsSelected, true);
});

test('selectHotStandaloneSessions returns empty hot list when all standalone sessions are stale and unpinned', () => {
  const sessions = [makeSession('old-1', 3 * DAY), makeSession('old-2', 4 * DAY)];
  const result = selectHotStandaloneSessions({
    standaloneSessions: sessions,
    needsHumanSessionIds: new Set(),
    nowMs: NOW,
  });
  assert.deepEqual(result.hotSessions, []);
  assert.equal(result.totalActiveCount, 2);
  assert.equal(result.containsSelected, false);
});
