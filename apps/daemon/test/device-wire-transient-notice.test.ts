import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import {
  TRANSIENT_NOTICE_MAX_MESSAGE_CHARS,
  type Activity,
  type Detail,
  type PierEvent,
  type Session,
} from '@ai-pier/core';
import { createPostgresHubStorage } from '../../../packages/hub/src/index.ts';
import { patchCatalogActivity } from '../../../packages/sdk/src/catalog-activity-patch.ts';
import { CatalogActivityTracker } from '../../../packages/sdk/src/catalog-reconcile.ts';
import { applyCatalogChangesToSnapshot } from '../../../packages/sdk/src/catalog-store.ts';
import { eventBatchSchema, listSchema, normalizeWireActivity } from '../src/device-wire.ts';
import { buildDiagnosticBundle, formatDiagnosticMarkdown } from '../src/diagnostic-bundle.ts';
import { EventStore } from '../src/event-store.ts';
import { createSessionSummaryProjector } from '../src/server/session-summary-projector.ts';
import { remoteSessionSnapshotEqual } from '../src/storage/event-logic.ts';
import { asEventStorage } from '../src/storage/sqlite.ts';

const sessionId = `codex.${'b'.repeat(24)}.retry-1`;
const observedAt = '2026-12-31T14:43:00.000Z';

function makeSession(activity: Activity): Session {
  return {
    id: sessionId,
    nativeId: 'retry-1',
    agent: 'codex',
    title: 'Long running task',
    cwd: '/tmp/work',
    updatedAt: observedAt,
    activity,
  };
}

test('device-wire validates, clamps, redacts, and strips non-running transientNotice losslessly', () => {
  // Raw unclamped message (>240 chars) or non-positive attempt is rejected by the wire schema.
  const badLen = listSchema.safeParse({
    sessions: [
      makeSession({
        state: 'running',
        transientNotice: { kind: 'retrying', message: 'x'.repeat(400), attempt: 1 },
      }),
    ],
    issues: [],
  });
  assert.equal(badLen.success, false);

  const badAttempt = listSchema.safeParse({
    sessions: [
      makeSession({
        state: 'running',
        transientNotice: { kind: 'retrying', message: 'Timeout', attempt: 0 },
      }),
    ],
    issues: [],
  });
  assert.equal(badAttempt.success, false);

  // Producer-side normalizeWireActivity clamps, redacts secrets, and makes frames schema-valid.
  const normalized = normalizeWireActivity<Activity>({
    state: 'running',
    since: observedAt,
    transientNotice: {
      kind: 'retrying',
      message: 'Upstream timed out Bearer sk-secretValue1234567890 ' + 'x'.repeat(300),
      attempt: 5,
      at: observedAt,
    },
  });
  assert.ok(normalized.transientNotice);
  assert.ok(normalized.transientNotice.message.length <= TRANSIENT_NOTICE_MAX_MESSAGE_CHARS);
  assert.equal(normalized.transientNotice.message.includes('sk-secretValue'), false);
  assert.equal(normalized.transientNotice.attempt, 5);

  const listParsed = listSchema.safeParse({ sessions: [makeSession(normalized)], issues: [] });
  assert.ok(listParsed.success, listParsed.success ? '' : JSON.stringify(listParsed.error.issues));
  assert.deepEqual(
    listParsed.data.sessions[0]?.activity.transientNotice,
    normalized.transientNotice,
  );

  const batchParsed = eventBatchSchema.safeParse({
    epoch: randomUUID(),
    rows: [
      {
        cwd: '/tmp/work',
        event: {
          cursor: 1,
          sessionId,
          agent: 'codex',
          observedAt,
          type: 'session.activity',
          source: 'native',
          activity: normalized,
        },
      },
    ],
  });
  assert.ok(
    batchParsed.success,
    batchParsed.success ? '' : JSON.stringify(batchParsed.error.issues),
  );
  assert.deepEqual(
    batchParsed.data.rows[0]?.event.activity?.transientNotice,
    normalized.transientNotice,
  );

  // Non-running activity strips transientNotice on BOTH producer normalization and hub schema parse.
  const idleWithStale = normalizeWireActivity<Activity>({
    state: 'idle',
    transientNotice: { kind: 'retrying', message: 'Stale retry', attempt: 2 },
  });
  assert.equal(idleWithStale.transientNotice, undefined);

  const hubParsedIdle = listSchema.safeParse({
    sessions: [
      makeSession({
        state: 'failed',
        transientNotice: { kind: 'retrying', message: 'Stale retry', attempt: 2 },
      }),
    ],
    issues: [],
  });
  assert.ok(hubParsedIdle.success);
  assert.equal(hubParsedIdle.data.sessions[0]?.activity.transientNotice, undefined);
});

test('SQLite EventStore, fastpath, catalog projection, projector, diagnostics, and SDK propagate transientNotice transitions end-to-end', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-transient-notice-store-'));
  const store = new EventStore(dir);
  const eventsStorage = asEventStorage(store);
  const projector = createSessionSummaryProjector({ events: eventsStorage });
  const emitted: PierEvent[] = [];
  const unsub = store.subscribe(({ event }) => emitted.push(event));

  t.after(async () => {
    unsub();
    projector.close();
    store.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Initial running session with no transientNotice.
  const s0 = makeSession({ state: 'running', since: observedAt });
  store.catalog({ sessions: [s0], issues: [] }, () => true, ['codex']);
  emitted.length = 0;

  // 2. While staying `running`, transientNotice appears (attempt 1) -> must bypass fastpath & emit session.activity!
  const s1 = makeSession({
    state: 'running',
    since: observedAt,
    transientNotice: {
      kind: 'retrying',
      message: 'Upstream connection timed out',
      attempt: 1,
      at: '2026-12-31T14:44:00.000Z',
    },
  });
  store.catalog({ sessions: [s1], issues: [] }, () => true, ['codex']);
  const act1 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act1, 'appearing transientNotice during running must emit session.activity');
  assert.equal(act1.activity?.transientNotice?.attempt, 1);

  const cat1 = store.catalogAfter(0);
  assert.equal(cat1?.list.sessions[0]?.activity.transientNotice?.attempt, 1);
  emitted.length = 0;

  // 3. Attempt increments (1 -> 2) via detail() -> emits session.activity and updates catalog!
  const detail2: Detail = {
    session: makeSession({
      state: 'running',
      since: observedAt,
      transientNotice: {
        kind: 'retrying',
        message: 'Upstream connection timed out',
        attempt: 2,
        at: '2026-12-31T14:45:00.000Z',
      },
    }),
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
  };
  store.detail(detail2);
  const act2 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act2, 'attempt increment must emit session.activity');
  assert.equal(act2.activity?.transientNotice?.attempt, 2);
  emitted.length = 0;

  // 4. Normal output resumes (transientNotice cleared while still running) -> emits session.activity with undefined notice!
  const s3 = makeSession({ state: 'running', since: observedAt });
  store.catalog({ sessions: [s3], issues: [] }, () => true, ['codex']);
  const act3 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act3, 'clearing transientNotice while running must emit session.activity');
  assert.equal(act3.activity?.transientNotice, undefined);
  assert.equal(store.catalogAfter(0)?.list.sessions[0]?.activity.transientNotice, undefined);
  emitted.length = 0;

  // 5. Remote snapshot equality detects transientNotice changes.
  assert.equal(remoteSessionSnapshotEqual(s0, s1), false);
  assert.equal(remoteSessionSnapshotEqual(s1, detail2.session), false);
  assert.equal(remoteSessionSnapshotEqual(s0, s3), true);

  // 6. SessionSummaryProjector preserves sanitized running notice and strips non-running notice.
  const projectedRunning = await projector.projectSession(s1.id, s1);
  assert.deepEqual(projectedRunning.activity.transientNotice, s1.activity.transientNotice);
  const projectedIdle = await projector.projectSession(
    s1.id,
    makeSession({ state: 'idle', transientNotice: s1.activity.transientNotice }),
  );
  assert.equal(projectedIdle.activity.transientNotice, undefined);

  // 7. Diagnostic bundle & markdown capture running transientNotice without leaking secrets.
  const bundle = await buildDiagnosticBundle({
    sessionId: s1.id,
    daemonInfo: { version: '0.16.54', role: 'hub', online: true },
    sessions: [s1],
    includeLogs: false,
  });
  assert.equal(bundle.session?.activity?.transientNotice?.kind, 'retrying');
  assert.equal(bundle.session?.activity?.transientNotice?.attempt, 1);
  const md = formatDiagnosticMarkdown(bundle);
  assert.match(md, /transientNotice=`retrying\(#1\): Upstream connection timed out`/);

  // 8. SDK CatalogActivityTracker, patchCatalogActivity, and applyCatalogChangesToSnapshot propagate appear -> update -> clear.
  const tracker = new CatalogActivityTracker();
  const baseCatalog = {
    catalog: { revision: 1 },
    sessions: [s0],
    issues: [],
  };
  const patched1 = patchCatalogActivity(baseCatalog, act1, tracker, 1);
  assert.equal(patched1?.sessions[0]?.activity.transientNotice?.attempt, 1);
  const patched2 = patchCatalogActivity(patched1, act2, tracker, 1);
  assert.equal(patched2?.sessions[0]?.activity.transientNotice?.attempt, 2);
  const patched3 = patchCatalogActivity(patched2, act3, tracker, 1);
  assert.equal(patched3?.sessions[0]?.activity.transientNotice, undefined);

  // applyCatalogChangesToSnapshot preserves attempt increment cleanly.
  const deltaApplied = applyCatalogChangesToSnapshot(
    baseCatalog,
    {
      baseRevision: 1,
      revision: 2,
      changes: [
        {
          revision: 2,
          op: 'upsert',
          sessionId: s1.id,
          cwd: s1.cwd,
          session: s1,
          recordedAt: observedAt,
        },
      ],
    },
    new CatalogActivityTracker(),
  );
  assert.equal(deltaApplied?.sessions[0]?.activity.transientNotice?.attempt, 1);
});

test('PostgreSQL EventStorage emits session.activity on transientNotice appear, increment, and clear while staying running', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-transient-notice-pg-'));
  const db = new PGlite();
  await db.waitReady;
  const storage = createPostgresHubStorage({
    stateDir: dir,
    name: 'transient-notice-test',
    executor: db,
    schema: 'pier_transient_notice',
  });
  await storage.init();
  const emitted: PierEvent[] = [];
  const unsub = storage.events.subscribe(({ event }) => emitted.push(event));

  t.after(async () => {
    unsub();
    await storage.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  });

  const s0 = makeSession({ state: 'running', since: observedAt });
  await storage.events.catalog({ sessions: [s0], issues: [] }, () => true, ['codex']);
  emitted.length = 0;

  const s1 = makeSession({
    state: 'running',
    since: observedAt,
    transientNotice: {
      kind: 'retrying',
      message: 'Upstream connection timed out',
      attempt: 1,
      at: '2026-12-31T14:44:00.000Z',
    },
  });
  await storage.events.catalog({ sessions: [s1], issues: [] }, () => true, ['codex']);
  const act1 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act1, 'Postgres catalog must emit session.activity when transientNotice appears');
  assert.equal(act1.activity?.transientNotice?.attempt, 1);
  emitted.length = 0;

  const s2 = makeSession({
    state: 'running',
    since: observedAt,
    transientNotice: {
      kind: 'retrying',
      message: 'Upstream connection timed out',
      attempt: 2,
      at: '2026-12-31T14:45:00.000Z',
    },
  });
  await storage.events.upsertCatalogSession(s2);
  const act2 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act2, 'Postgres upsert must emit session.activity when attempt increments');
  assert.equal(act2.activity?.transientNotice?.attempt, 2);
  emitted.length = 0;

  await storage.events.detail({
    session: makeSession({ state: 'running', since: observedAt }),
    access: { mode: 'reply' },
    acceptsImages: false,
    messages: [],
  });
  const act3 = emitted.find((e) => e.type === 'session.activity');
  assert.ok(act3, 'Postgres detail must emit session.activity when transientNotice clears');
  assert.equal(act3.activity?.transientNotice, undefined);
});
