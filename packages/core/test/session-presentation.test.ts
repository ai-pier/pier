import assert from 'node:assert/strict';
import test from 'node:test';
import {
  FAILED_ATTENTION_WINDOW_MS,
  computeSessionAttention,
  countUnresolvedApprovals,
  failedAttentionExpiresAtMs,
  hasCatalogSessionMetadataDrift,
  isLiveRunningActivity,
  isTerminalSessionActivity,
  mergeCatalogSessionMetadata,
  nextAttentionExpiryMs,
  projectSessionActivity,
  reconcileSessionActivitySnapshot,
  summarizeSessionTriage,
  type Session,
} from '../src/index.ts';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's-1',
    nativeId: 'n-1',
    agent: 'codex',
    cwd: '/tmp/workspace',
    title: 'Session One',
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'idle' },
    ...overrides,
  };
}

test('projectSessionActivity counts only unresolved approvals and clears stale waiting-approval when all are resolved', () => {
  assert.equal(countUnresolvedApprovals([{ outcome: 'approved' }, { outcome: 'denied' }]), 0);
  assert.equal(countUnresolvedApprovals([{ outcome: 'approved' }, {}]), 1);

  // Resolved approvals do not project idle into waiting-approval
  const idleWithResolved = projectSessionActivity({
    activity: { state: 'idle' },
    approvals: [{ outcome: 'approved' }],
  });
  assert.equal(idleWithResolved.state, 'idle');

  // Unresolved approval overrides running
  const runningWithPending = projectSessionActivity({
    activity: { state: 'running', since: '2026-12-30T10:00:00.000Z', queuedCount: 2 },
    approvals: [{ outcome: 'approved' }, {}],
  });
  assert.equal(runningWithPending.state, 'waiting-approval');
  assert.equal(runningWithPending.queuedCount, 2);

  // Stale waiting-approval base state clears when all supplied approvals are resolved
  const staleWaiting = projectSessionActivity({
    activity: { state: 'waiting-approval', since: '2026-12-30T10:00:00.000Z' },
    approvals: [{ outcome: 'approved' }],
  });
  assert.equal(staleWaiting.state, 'idle');
});

test('reconcileSessionActivitySnapshot rejects stale cursor, revision, and timestamp while preserving queuedCount', () => {
  const current = reconcileSessionActivitySnapshot(undefined, {
    sessionId: 's-1',
    activity: { state: 'waiting-approval', since: '2026-12-30T10:01:00.000Z', queuedCount: 3 },
    cursor: 20,
    revision: 5,
    updatedAt: '2026-12-30T10:01:00.000Z',
  });

  // Lower cursor rejected
  const staleCursor = reconcileSessionActivitySnapshot(current, {
    sessionId: 's-1',
    activity: { state: 'running' },
    cursor: 19,
    updatedAt: '2026-12-30T10:02:00.000Z',
  });
  assert.equal(staleCursor, current);

  // Lower revision rejected when cursor absent
  const staleRevision = reconcileSessionActivitySnapshot(current, {
    sessionId: 's-1',
    activity: { state: 'running' },
    revision: 4,
    updatedAt: '2026-12-30T10:02:00.000Z',
  });
  assert.equal(staleRevision, current);

  // Older timestamp rejected when cursor and revision absent
  const staleTime = reconcileSessionActivitySnapshot(current, {
    sessionId: 's-1',
    activity: { state: 'running' },
    updatedAt: '2026-12-30T10:00:30.000Z',
  });
  assert.equal(staleTime, current);

  // Newer cursor accepted and preserves queuedCount when omitted by native SSE event
  const fresher = reconcileSessionActivitySnapshot(current, {
    sessionId: 's-1',
    activity: { state: 'running', since: '2026-12-30T10:02:00.000Z' },
    cursor: 21,
    updatedAt: '2026-12-30T10:02:00.000Z',
  });
  assert.equal(fresher.activity.state, 'running');
  assert.equal(fresher.activity.queuedCount, 3);
  assert.equal(fresher.cursor, 21);
});

test('isLiveRunningActivity treats non-blocking waiting as running but excludes blocking and terminal states', () => {
  assert.equal(isLiveRunningActivity({ state: 'running' }), true);
  assert.equal(
    isLiveRunningActivity({
      state: 'idle',
      waiting: [{ id: 'w1', kind: 'subagent', label: 'worker' }],
    }),
    true,
  );
  assert.equal(
    isLiveRunningActivity({
      state: 'waiting-approval',
      waiting: [{ id: 'w1', kind: 'subagent', label: 'worker' }],
    }),
    false,
  );
  assert.equal(
    isLiveRunningActivity({
      state: 'failed',
      waiting: [{ id: 'w1', kind: 'subagent', label: 'stale worker' }],
    }),
    false,
  );
  assert.equal(
    isTerminalSessionActivity({
      state: 'interrupted',
      waiting: [{ id: 'w1', kind: 'subagent', label: 'stale worker' }],
    }),
    true,
  );
});

test('summarizeSessionTriage counts attention and running orthogonally and respects plugin partitions and 72h expiry', () => {
  const now = Date.parse('2026-12-30T12:00:00.000Z');
  const recentFailAt = new Date(now - 2 * 60 * 60 * 1000).toISOString();
  const expiredFailAt = new Date(now - FAILED_ATTENTION_WINDOW_MS - 1000).toISOString();

  const runningWithPluginAttention = makeSession({
    id: 's-run-esc',
    activity: { state: 'running' },
  });
  const backgroundWaiting = makeSession({
    id: 's-wait',
    activity: {
      state: 'idle',
      waiting: [{ id: 'w1', kind: 'task', label: 'build' }],
    },
  });
  const suppressedFailed = makeSession({
    id: 's-suppressed',
    activity: { state: 'failed', since: recentFailAt },
  });
  const expiredFailed = makeSession({
    id: 's-expired',
    activity: { state: 'failed', since: expiredFailAt },
  });
  const activeFailed = makeSession({
    id: 's-failed',
    activity: { state: 'failed', since: recentFailAt },
  });

  const sessions = [
    runningWithPluginAttention,
    backgroundWaiting,
    suppressedFailed,
    expiredFailed,
    activeFailed,
  ];
  const summary = summarizeSessionTriage(sessions, {
    pluginAttentionIds: new Set(['s-run-esc']),
    suppressedFailureIds: new Set(['s-suppressed']),
    now,
  });

  assert.equal(summary.attentionCount, 2, 'plugin attention + active recent failure');
  assert.equal(
    summary.runningCount,
    2,
    'running session with plugin attention + background waiting',
  );
  assert.equal(summary.hasAttention, true);
  assert.equal(summary.hasRunning, true);

  const expectedExpiry = Date.parse(recentFailAt) + FAILED_ATTENTION_WINDOW_MS;
  assert.equal(failedAttentionExpiresAtMs(activeFailed), expectedExpiry);
  assert.equal(nextAttentionExpiryMs(sessions, now), expectedExpiry);

  const attentionItems = computeSessionAttention([activeFailed], { now });
  assert.equal(attentionItems.length, 1);
  assert.equal(attentionItems[0]?.expiresAt, new Date(expectedExpiry).toISOString());
});

test('mergeCatalogSessionMetadata reconciles title, customTitle, archived, maxPermissionMode, and visibility', () => {
  const detailSession = makeSession({
    title: 'Old Title',
    archived: false,
  });
  const unchanged = mergeCatalogSessionMetadata(
    detailSession,
    makeSession({ title: 'Old Title', archived: false }),
  );
  assert.equal(unchanged, detailSession);
  assert.equal(hasCatalogSessionMetadataDrift(detailSession, unchanged), false);

  const catalogSession = makeSession({
    title: 'Renamed Title',
    customTitle: 'Renamed Title',
    archived: true,
    maxPermissionMode: 'plan',
    visibility: 'hidden',
  });
  assert.equal(hasCatalogSessionMetadataDrift(detailSession, catalogSession), true);
  const merged = mergeCatalogSessionMetadata(detailSession, catalogSession);
  assert.equal(merged.title, 'Renamed Title');
  assert.equal(merged.customTitle, 'Renamed Title');
  assert.equal(merged.archived, true);
  assert.equal(merged.maxPermissionMode, 'plan');
  assert.equal(merged.visibility, 'hidden');
});
