import assert from 'node:assert/strict';
import test from 'node:test';
import type { PierEvent, PierObservation, Session, SessionList } from '@ai-pier/core';
import { patchCatalogActivity } from '../src/catalog-activity-patch.ts';
import { CatalogActivityTracker } from '../src/catalog-reconcile.ts';
import { createSessionHudController } from '../src/hud-session-state.ts';

function makeSession(overrides: Partial<Session> = {}): Session {
  return {
    id: 's1',
    nativeId: 'n1',
    agent: 'codex',
    cwd: '/tmp/proj',
    title: 'Session One',
    updatedAt: '2026-12-30T10:00:00.000Z',
    activity: { state: 'running', since: '2026-12-30T10:00:00.000Z' },
    ...overrides,
  };
}

test('CatalogActivityTracker prevents late in-flight catalog responses from rolling back newer SSE activity', () => {
  const tracker = new CatalogActivityTracker();

  // T1: catalog fetch #1 starts while session is running
  const startedToken = 1;
  const cachedCatalog: SessionList = {
    sessions: [makeSession({ activity: { state: 'running', queuedCount: 2 } })],
    issues: [],
    catalog: { revision: 10 },
  };

  // T2: before fetch #1 finishes, SSE delivers waiting-approval at fetchToken 1
  const sseEvent: PierObservation = {
    source: 'native',
    sessionId: 's1',
    type: 'session.activity',
    cursor: 42,
    observedAt: '2026-12-30T10:00:05.000Z',
    activity: { state: 'waiting-approval', since: '2026-12-30T10:00:05.000Z' },
  };
  const patched = patchCatalogActivity(cachedCatalog, sseEvent, tracker, startedToken + 1);
  assert.ok(patched);
  assert.equal(patched.sessions[0]?.activity.state, 'waiting-approval');
  assert.equal(patched.sessions[0]?.activity.queuedCount, 2);

  // T4: stale catalog fetch #1 returns running (older revision/timestamp)
  const lateCatalog: SessionList = {
    sessions: [
      makeSession({
        updatedAt: '2026-12-30T10:00:00.000Z',
        activity: { state: 'running', since: '2026-12-30T10:00:00.000Z', queuedCount: 2 },
      }),
    ],
    issues: [],
    catalog: { revision: 10 },
  };
  const reconciled = tracker.reconcileCatalog(lateCatalog, startedToken);
  assert.equal(reconciled.sessions[0]?.activity.state, 'waiting-approval');
  assert.equal(reconciled.sessions[0]?.activity.queuedCount, 2);
});

test('CatalogActivityTracker rejects late waiting-approval SSE after approval resolution in detail', () => {
  const tracker = new CatalogActivityTracker();
  const initialCatalog: SessionList = {
    sessions: [
      makeSession({
        activity: { state: 'waiting-approval', since: '2026-12-30T10:00:00.000Z' },
      }),
    ],
    issues: [],
  };

  // Detail confirms approval was resolved at 10:00:10
  const afterDetail = tracker.patchCatalogFromDetail(
    initialCatalog,
    {
      session: makeSession({
        updatedAt: '2026-12-30T10:00:10.000Z',
        activity: { state: 'waiting-approval', since: '2026-12-30T10:00:10.000Z' },
      }),
      approvals: [{ id: 'a1', kind: 'command', title: 'Run test', outcome: 'approved' }],
      messages: [],
      access: { mode: 'reply' },
    },
    1,
  );
  assert.ok(afterDetail);
  assert.equal(afterDetail.sessions[0]?.activity.state, 'idle');

  // Late SSE from 10:00:02 tries to flip it back to waiting-approval
  const lateSse: PierObservation = {
    source: 'native',
    sessionId: 's1',
    type: 'session.activity',
    observedAt: '2026-12-30T10:00:02.000Z',
    activity: { state: 'waiting-approval', since: '2026-12-30T10:00:02.000Z' },
  };
  const afterLateSse = patchCatalogActivity(afterDetail, lateSse, tracker, 1);
  assert.equal(afterLateSse, afterDetail, 'stale SSE must be ignored without mutating catalog');
  assert.equal(afterLateSse?.sessions[0]?.activity.state, 'idle');
});

test('SessionHudController ignores stale turn.completed arriving after a newer running turn', async () => {
  let emit: ((event: PierEvent) => void) | undefined;
  const controller = createSessionHudController({
    client: {
      async list() {
        return {
          sessions: [
            makeSession({
              activity: { state: 'running', since: '2026-12-30T10:05:00.000Z' },
            }),
          ],
          issues: [],
        };
      },
      async readSessionReadCursors() {
        return {};
      },
      async markSessionsRead() {
        return { cursors: {}, updated: {} };
      },
    },
    onEvent(listener) {
      emit = listener;
      return () => {
        emit = undefined;
      };
    },
    pollIntervalMs: 0,
  });

  controller.start();
  await controller.refresh();
  assert.equal(controller.getSnapshot().byId.get('s1')?.status, 'working');

  // Late turn.completed from previous turn (10:04:50 < 10:05:00)
  emit?.({
    cursor: 10,
    eventId: 'evt-late-completed',
    agent: 'codex',
    source: 'native',
    sessionId: 's1',
    type: 'turn.completed',
    observedAt: '2026-12-30T10:04:50.000Z',
  });
  assert.equal(
    controller.getSnapshot().byId.get('s1')?.status,
    'working',
    'late turn.completed must not roll back newer running turn to idle',
  );
  controller.dispose();
});
