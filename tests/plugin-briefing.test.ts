import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { promisify } from 'node:util';
import { PGlite } from '@electric-sql/pglite';
import {
  PierError,
  type Adapter,
  type NativeSession,
  type PierEvent,
} from '../packages/core/src/index.ts';
import type {
  PierPluginServerHost,
  PluginPostgresDatabaseContext,
  PluginSqlExecutor,
  SessionTopologyInfo,
} from '../packages/core/src/plugin.ts';
import { SendJournal } from '../apps/daemon/src/journal.ts';
import { buildServer } from '../apps/daemon/src/server.ts';
import { PierService } from '../packages/core/src/service.ts';
import {
  BriefingCollector,
  BriefingDigestRunner,
  BriefingScheduler,
  BriefingService,
  computeNextScheduledDigest,
  createBriefingPlugin,
  createDefaultBriefingCoordinator,
  DEFAULT_BRIEFING_PROMPT,
  GLOBAL_COORDINATOR_ID,
  nextCronRun,
  parseCoordinatorDigestPayload,
  parseCronExpression,
  PostgresBriefingStore,
  SqliteBriefingStore,
  truncateUtf8,
  type BriefingStoreLike,
} from '../plugins/briefing/src/index.ts';
import { createMattersPlugin } from '../plugins/matters/src/index.ts';
import { reconcileAttentionItems } from '../plugins/briefing/src/attention-sync.ts';
import { buildBriefingStatusSnapshot } from '../plugins/briefing/src/service-coordinators.ts';
import { resolveQuickCreateTarget } from '../plugins/briefing/src/web/types.ts';

const execFileAsync = promisify(execFile);
const cliEntry = resolve('apps/daemon/src/cli.ts');

function createPgliteContext(pg: PGlite, schema = 'public'): PluginPostgresDatabaseContext {
  const exec: PluginSqlExecutor = {
    async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly unknown[],
    ) {
      const res = await pg.query<TRow>(sql, params ? [...params] : undefined);
      return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
    },
  };
  return {
    driver: 'postgres',
    schema,
    query: exec.query,
    async transaction<T>(fn: (tx: PluginSqlExecutor) => Promise<T>): Promise<T> {
      return pg.transaction(async (tx) =>
        fn({
          async query<TRow extends Record<string, unknown> = Record<string, unknown>>(
            sql: string,
            params?: readonly unknown[],
          ) {
            const res = await tx.query<TRow>(sql, params ? [...params] : undefined);
            return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
          },
        }),
      );
    },
    async ping() {
      await pg.query('SELECT 1');
      return true;
    },
  };
}

async function runSymmetricStoreSuite(store: BriefingStoreLike) {
  const owner = 'admin';
  const nowIso = new Date().toISOString();

  // Default state has 0 coordinators, overview hidden, and undismissed hint
  assert.deepEqual(await store.listCoordinators(owner), []);
  const prefs0 = await store.getOwnerPrefs(owner);
  assert.equal(prefs0.overviewEnabled, false);
  assert.equal(prefs0.hintDismissedAt, undefined);

  const prefsEnabled = await store.saveOwnerPrefs({
    ...prefs0,
    overviewEnabled: true,
    updatedAt: nowIso,
  });
  assert.equal(prefsEnabled.overviewEnabled, true);
  const prefsHidden = await store.saveOwnerPrefs({
    ...prefsEnabled,
    overviewEnabled: false,
    updatedAt: nowIso,
  });
  assert.equal(prefsHidden.overviewEnabled, false);

  // Save owner prefs (hint dismissal + default coordinator)
  const coordA = await store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-a',
      ownerId: owner,
      name: '核心研发总控',
      scope: { kind: 'groups', groupIds: ['grp-core'], includeDescendants: true },
      nowIso,
    }),
    coordinatorSessionId: 'codex.aaaa.coord-a',
    morningEnabled: true,
    morningTime: '09:30',
    notifyDigestEnabled: true,
  });
  const coordB = await store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-b',
      ownerId: owner,
      name: '运营总控',
      scope: { kind: 'groups', groupIds: ['grp-ops'], includeDescendants: false },
      nowIso,
    }),
    coordinatorSessionId: 'codex.aaaa.coord-b',
    deterministicOnly: true,
  });
  assert.equal(coordA.scope.kind, 'groups');
  assert.deepEqual(coordA.scope.groupIds, ['grp-core']);
  assert.equal(coordA.scope.includeDescendants, true);
  assert.equal(coordB.deterministicOnly, true);
  assert.equal((await store.listCoordinators(owner)).length, 2);
  assert.equal((await store.findCoordinatorsBySessionId('codex.aaaa.coord-a')).length, 1);

  const savedPrefs = await store.saveOwnerPrefs({
    ownerId: owner,
    overviewEnabled: true,
    hintDismissedAt: nowIso,
    defaultCoordinatorId: coordA.id,
    updatedAt: nowIso,
  });
  assert.equal(savedPrefs.hintDismissedAt, nowIso);
  assert.equal(savedPrefs.defaultCoordinatorId, coordA.id);

  // Deterministic item stored once under GLOBAL_COORDINATOR_ID (''); AI items isolated per coordinator
  const detItem = await store.upsertItem({
    ownerId: owner,
    coordinatorId: GLOBAL_COORDINATOR_ID,
    dedupeKey: 'det:approval:s1',
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    groupId: 'grp-core',
    groupTitle: 'Core Platform',
    source: 'deterministic',
    priority: 'urgent',
    reason: 'approval.requested',
    title: 'Approve rm command',
    summary: 'Needs approval to clean build dir',
    suggestedOptions: ['Approve', 'Reject'],
  });
  const aiItemA = await store.upsertItem({
    ownerId: owner,
    coordinatorId: coordA.id,
    dedupeKey: 'coord:s2:digest',
    sessionId: 's2',
    sessionTitle: 'Docs Sync',
    source: 'coordinator',
    priority: 'digest',
    reason: 'coordinator_digest',
    title: 'Docs updated (A)',
    summary: 'Minor progress update',
  });
  const aiItemB = await store.upsertItem({
    ownerId: owner,
    coordinatorId: coordB.id,
    dedupeKey: 'coord:s2:digest',
    sessionId: 's2',
    sessionTitle: 'Docs Sync',
    source: 'coordinator',
    priority: 'review',
    reason: 'coordinator_digest',
    title: 'Ops review (B)',
    summary: 'Ready for review in B',
  });
  assert.notEqual(aiItemA.id, aiItemB.id);
  assert.equal(detItem.coordinatorId, undefined);
  assert.equal(aiItemA.coordinatorId, coordA.id);
  assert.equal(aiItemB.coordinatorId, coordB.id);

  const counts = await store.countItems(owner);
  assert.equal(counts.urgent, 1);
  assert.equal(counts.review, 1);
  assert.equal(counts.digest, 1);
  assert.equal(counts.actionable, 2);

  // Snooze & wake
  const pastIso = new Date(Date.now() - 10_000).toISOString();
  await store.updateItemStatus(owner, detItem.id, { status: 'snoozed', snoozedUntil: pastIso });
  assert.equal((await store.countItems(owner)).snoozed, 1);
  assert.equal(await store.wakeSnoozedItems(owner, new Date().toISOString()), 1);
  assert.equal((await store.getItem(owner, detItem.id))?.status, 'open');

  // Per-coordinator watermarks & buffer isolation
  const bA = await store.appendBuffer({
    ownerId: owner,
    coordinatorId: coordA.id,
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    turnId: 't1',
    excerpt: 'Completed phase 1',
    eventAt: nowIso,
  });
  const bADup = await store.appendBuffer({
    ownerId: owner,
    coordinatorId: coordA.id,
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    turnId: 't1',
    excerpt: 'Duplicate turn',
    eventAt: nowIso,
  });
  const bB = await store.appendBuffer({
    ownerId: owner,
    coordinatorId: coordB.id,
    sessionId: 's1',
    sessionTitle: 'API Refactor',
    turnId: 't1',
    excerpt: 'Independent buffer for B',
    eventAt: nowIso,
  });
  assert.equal(bA.inserted, true);
  assert.equal(bADup.inserted, false);
  assert.equal(bB.inserted, true);
  assert.equal(await store.countUnconsumedBuffer(owner, coordA.id), 1);
  assert.equal(await store.countUnconsumedBuffer(owner, coordB.id), 1);

  await store.setWatermark(owner, coordA.id, 's1', 't1', nowIso);
  assert.equal((await store.getWatermark(owner, coordA.id, 's1'))?.lastProcessedTurnId, 't1');
  assert.equal(await store.getWatermark(owner, coordB.id, 's1'), undefined);
  await store.markBufferConsumed(owner, coordA.id, [bA.entry!.id], nowIso);
  assert.equal(await store.countUnconsumedBuffer(owner, coordA.id), 0);
  assert.equal(await store.countUnconsumedBuffer(owner, coordB.id), 1);

  // Per-coordinator memories & audits isolation
  await store.upsertMemory({
    ownerId: owner,
    coordinatorId: coordA.id,
    key: 'quiet-hours',
    title: 'Core Quiet Hours',
    content: 'No ping after 22:00',
    updatedBy: 'admin',
  });
  await store.upsertMemory({
    ownerId: owner,
    coordinatorId: coordB.id,
    key: 'quiet-hours',
    title: 'Ops Quiet Hours',
    content: 'No ping after 20:00',
    updatedBy: 'admin',
  });
  assert.equal((await store.listMemories(owner, coordA.id))[0]?.title, 'Core Quiet Hours');
  assert.equal((await store.listMemories(owner, coordB.id))[0]?.title, 'Ops Quiet Hours');

  await store.recordAudit({
    ownerId: owner,
    coordinatorId: coordA.id,
    sessionId: 's2',
    action: 'auto_advance',
    summary: 'Auto-approved in A',
  });
  assert.equal((await store.listAudits(owner, coordA.id)).length, 1);
  assert.equal((await store.listAudits(owner, coordB.id)).length, 0);

  // Deleting Coordinator B deletes its isolated data but preserves Coordinator A and deterministic items!
  assert.equal(await store.deleteCoordinator(owner, coordB.id), true);
  assert.equal((await store.listCoordinators(owner)).length, 1);
  assert.equal(await store.getItem(owner, aiItemB.id), undefined);
  assert.ok(await store.getItem(owner, detItem.id));
  assert.ok(await store.getItem(owner, aiItemA.id));
  assert.equal((await store.listMemories(owner, coordA.id)).length, 1);

  // Auto-resolve by session
  assert.equal(await store.resolveItemsBySession(owner, 's1', 'human_send'), 1);
  assert.equal((await store.getItem(owner, detItem.id))?.status, 'resolved');
}

test('cron parser & schedule calculator support 5-field cron, DST transitions, and strict edge-case guards', () => {
  const parsed = parseCronExpression('30 9 * * 1-5');
  assert.equal(parsed.normalized, '30 9 * * 1-5');
  assert.throws(() => parseCronExpression('bad cron'));
  assert.throws(() => parseCronExpression('0 9 30 2 *'));
  assert.throws(() => parseCronExpression('5/10 * * * *'));
  assert.throws(() =>
    nextCronRun('0 9 * * *', 'Mars/Olympus_Mons', Date.parse('2026-12-23T00:00:00Z')),
  );

  assert.equal(
    nextCronRun('15 10 * * *', 'UTC', Date.parse('2026-12-23T09:00:00Z')),
    '2026-12-23T10:15:00.000Z',
  );
  assert.equal(
    nextCronRun('30 2 * * *', 'America/New_York', Date.parse('2026-03-08T06:00:00Z')),
    '2026-03-09T06:30:00.000Z',
  );

  const baseMs = Date.parse('2026-12-23T00:00:00Z');
  const next = computeNextScheduledDigest(
    {
      morningEnabled: true,
      morningTime: '09:30',
      eveningEnabled: true,
      eveningTime: '21:30',
      timezone: 'Asia/Shanghai',
    },
    baseMs,
  );
  assert.ok(next);
  assert.equal(next.trigger, 'morning');
  assert.equal(next.nextRunAt, '2026-12-23T01:30:00.000Z');
});

test('SQLite and PostgreSQL stores are 100% symmetric and migrate legacy v1 databases smoothly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const sqlite = new SqliteBriefingStore(dir);
  t.after(() => sqlite.close());
  await runSymmetricStoreSuite(sqlite);

  const pg = new PGlite();
  t.after(() => pg.close());
  const pgStore = new PostgresBriefingStore(createPgliteContext(pg, 'briefing_test'));
  await pgStore.init();
  t.after(() => pgStore.close());
  await runSymmetricStoreSuite(pgStore);

  // Smooth v1 -> v2 SQLite migration test
  const v1Dir = await mkdtemp(join(tmpdir(), 'pier-briefing-v1-mig-'));
  t.after(() => rm(v1Dir, { recursive: true, force: true }));
  const pluginDir = join(v1Dir, 'plugins', 'briefing');
  mkdirSync(pluginDir, { recursive: true });
  const rawDb = new DatabaseSync(join(pluginDir, 'briefing.sqlite'));
  rawDb.exec(`
    CREATE TABLE briefing_configs (
      owner_id TEXT PRIMARY KEY, coordinator_session_id TEXT, deterministic_only INTEGER NOT NULL DEFAULT 0,
      debounce_seconds INTEGER NOT NULL DEFAULT 300, morning_enabled INTEGER NOT NULL DEFAULT 0,
      morning_time TEXT NOT NULL DEFAULT '09:30', evening_enabled INTEGER NOT NULL DEFAULT 0,
      evening_time TEXT NOT NULL DEFAULT '21:30', custom_cron TEXT, timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled INTEGER NOT NULL DEFAULT 0, default_prompt TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE briefing_digests (
      owner_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'idle', last_run_at TEXT, last_success_at TEXT,
      last_trigger TEXT, last_error TEXT, last_error_code TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
      pending_buffer_count INTEGER NOT NULL DEFAULT 0, next_scheduled_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE briefing_items (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, dedupe_key TEXT NOT NULL, session_id TEXT NOT NULL,
      session_title TEXT NOT NULL, group_id TEXT, group_title TEXT, source TEXT NOT NULL, priority TEXT NOT NULL,
      reason TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, suggested_options_json TEXT,
      recommended_action TEXT, status TEXT NOT NULL DEFAULT 'open', snoozed_until TEXT, resolved_at TEXT,
      resolved_by TEXT, last_request_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE(owner_id, dedupe_key)
    );
    CREATE TABLE briefing_watermarks (
      owner_id TEXT NOT NULL, session_id TEXT NOT NULL, last_processed_turn_id TEXT NOT NULL,
      last_event_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (owner_id, session_id)
    );
    CREATE TABLE briefing_buffer (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL, session_title TEXT NOT NULL,
      group_id TEXT, group_title TEXT, turn_id TEXT NOT NULL, excerpt TEXT NOT NULL, event_at TEXT NOT NULL,
      consumed_at TEXT, created_at TEXT NOT NULL, UNIQUE(owner_id, session_id, turn_id)
    );
    CREATE TABLE briefing_memories (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
      updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE(owner_id, key)
    );
    CREATE TABLE briefing_audits (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT, session_title TEXT, action TEXT NOT NULL,
      summary TEXT NOT NULL, request_id TEXT, created_at TEXT NOT NULL
    );
    INSERT INTO briefing_configs VALUES ('admin', 'sess-legacy-coord', 0, 120, 1, '09:00', 0, '21:30', NULL, 'Asia/Shanghai', 1, 'Legacy prompt', '2026-12-01T00:00:00Z');
    INSERT INTO briefing_items VALUES ('i-det', 'admin', 'det:approval:s1', 's1', 'S1', NULL, NULL, 'deterministic', 'urgent', 'approval.requested', 'Legacy Det', 'Body', '[]', NULL, 'open', NULL, NULL, NULL, NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO briefing_items VALUES ('i-ai', 'admin', 'coord:s1:1', 's1', 'S1', NULL, NULL, 'coordinator', 'review', 'coordinator_digest', 'Legacy AI', 'Body', '[]', NULL, 'open', NULL, NULL, NULL, NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO briefing_memories VALUES ('m1', 'admin', 'rule1', 'Rule 1', 'Keep quiet', 'admin', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  `);
  rawDb.close();

  const migrated = new SqliteBriefingStore(v1Dir);
  t.after(() => migrated.close());
  const migratedCoords = migrated.listCoordinators('admin');
  assert.equal(migratedCoords.length, 1);
  assert.equal(migratedCoords[0]!.id, 'legacy-admin');
  assert.equal(migratedCoords[0]!.coordinatorSessionId, 'sess-legacy-coord');
  assert.equal(migratedCoords[0]!.defaultPrompt, 'Legacy prompt');
  assert.equal(migrated.getItem('admin', 'i-det')?.coordinatorId, undefined);
  assert.equal(migrated.getItem('admin', 'i-ai')?.coordinatorId, 'legacy-admin');
  assert.equal(migrated.listMemories('admin', 'legacy-admin').length, 1);
  assert.equal(
    migrated.getOwnerPrefs('admin').overviewEnabled,
    true,
    'SQLite v1->v2->v3 must backfill overviewEnabled=true for existing coordinator owners',
  );

  // Smooth v2 -> v3 SQLite migration test (backfills owners with coordinators, keeps fresh owners false)
  const v2Dir = await mkdtemp(join(tmpdir(), 'pier-briefing-v2-mig-'));
  t.after(() => rm(v2Dir, { recursive: true, force: true }));
  const v2PluginDir = join(v2Dir, 'plugins', 'briefing');
  mkdirSync(v2PluginDir, { recursive: true });
  const rawV2Db = new DatabaseSync(join(v2PluginDir, 'briefing.sqlite'));
  rawV2Db.exec(`
    CREATE TABLE briefing_owner_prefs (
      owner_id TEXT PRIMARY KEY, hint_dismissed_at TEXT, default_coordinator_id TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE briefing_coordinators (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
      scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}', coordinator_session_id TEXT,
      deterministic_only INTEGER NOT NULL DEFAULT 0, default_prompt TEXT NOT NULL,
      debounce_seconds INTEGER NOT NULL DEFAULT 300, morning_enabled INTEGER NOT NULL DEFAULT 0,
      morning_time TEXT NOT NULL DEFAULT '09:30', evening_enabled INTEGER NOT NULL DEFAULT 0,
      evening_time TEXT NOT NULL DEFAULT '21:30', custom_cron TEXT, timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled INTEGER NOT NULL DEFAULT 0, last_digest_at TEXT,
      last_digest_status TEXT NOT NULL DEFAULT 'idle', last_digest_error TEXT,
      last_digest_error_code TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO briefing_owner_prefs VALUES ('fresh-user', NULL, NULL, '2026-12-01T00:00:00Z');
    INSERT INTO briefing_owner_prefs VALUES ('legacy-user', NULL, 'c1', '2026-12-01T00:00:00Z');
    INSERT INTO briefing_coordinators (id, owner_id, name, default_prompt, created_at, updated_at)
    VALUES ('c1', 'legacy-user', 'Legacy Coord', 'Prompt', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
  `);
  rawV2Db.close();
  const v2Migrated = new SqliteBriefingStore(v2Dir);
  t.after(() => v2Migrated.close());
  assert.equal(v2Migrated.getOwnerPrefs('legacy-user').overviewEnabled, true);
  assert.equal(v2Migrated.getOwnerPrefs('fresh-user').overviewEnabled, false);

  // Smooth v1 -> v2 PostgreSQL (PGlite) migration test
  const pgV1 = new PGlite();
  t.after(() => pgV1.close());
  await pgV1.exec(`
    CREATE TABLE "public"."pier_plugin_migrations" (
      plugin_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (plugin_id, version)
    );
    INSERT INTO "public"."pier_plugin_migrations" (plugin_id, version, name) VALUES ('briefing', 1, '001_briefing_initial');
    CREATE TABLE "public"."pier_briefing_configs" (
      owner_id TEXT PRIMARY KEY, coordinator_session_id TEXT, deterministic_only BOOLEAN NOT NULL DEFAULT FALSE,
      debounce_seconds INTEGER NOT NULL DEFAULT 300, morning_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      morning_time TEXT NOT NULL DEFAULT '09:30', evening_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      evening_time TEXT NOT NULL DEFAULT '21:30', custom_cron TEXT, timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled BOOLEAN NOT NULL DEFAULT FALSE, default_prompt TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    CREATE TABLE "public"."pier_briefing_digests" (
      owner_id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'idle', last_run_at TEXT, last_success_at TEXT,
      last_trigger TEXT, last_error TEXT, last_error_code TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
      pending_buffer_count INTEGER NOT NULL DEFAULT 0, next_scheduled_at TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE "public"."pier_briefing_items" (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, dedupe_key TEXT NOT NULL, session_id TEXT NOT NULL,
      session_title TEXT NOT NULL, group_id TEXT, group_title TEXT, source TEXT NOT NULL, priority TEXT NOT NULL,
      reason TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL, suggested_options_json TEXT,
      recommended_action TEXT, status TEXT NOT NULL DEFAULT 'open', snoozed_until TEXT, resolved_at TEXT,
      resolved_by TEXT, last_request_id TEXT, metadata_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
      UNIQUE (owner_id, dedupe_key)
    );
    CREATE TABLE "public"."pier_briefing_watermarks" (
      owner_id TEXT NOT NULL, session_id TEXT NOT NULL, last_processed_turn_id TEXT NOT NULL,
      last_event_at TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (owner_id, session_id)
    );
    CREATE TABLE "public"."pier_briefing_buffer" (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT NOT NULL, session_title TEXT NOT NULL,
      group_id TEXT, group_title TEXT, turn_id TEXT NOT NULL, excerpt TEXT NOT NULL, event_at TEXT NOT NULL,
      consumed_at TEXT, created_at TEXT NOT NULL, UNIQUE (owner_id, session_id, turn_id)
    );
    CREATE TABLE "public"."pier_briefing_memories" (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, key TEXT NOT NULL, title TEXT NOT NULL, content TEXT NOT NULL,
      updated_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, UNIQUE (owner_id, key)
    );
    CREATE TABLE "public"."pier_briefing_audits" (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, session_id TEXT, session_title TEXT, action TEXT NOT NULL,
      summary TEXT NOT NULL, request_id TEXT, created_at TEXT NOT NULL
    );
    INSERT INTO "public"."pier_briefing_configs" VALUES ('admin', 'pg-legacy-sess', FALSE, 180, TRUE, '09:00', FALSE, '21:30', NULL, 'Asia/Shanghai', TRUE, 'PG Legacy Prompt', '2026-12-01T00:00:00Z');
    INSERT INTO "public"."pier_briefing_items" VALUES ('pg-det', 'admin', 'det:approval:s1', 's1', 'S1', NULL, NULL, 'deterministic', 'urgent', 'approval.requested', 'PG Det', 'Body', '[]', NULL, 'open', NULL, NULL, NULL, NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO "public"."pier_briefing_items" VALUES ('pg-ai', 'admin', 'coord:s1:1', 's1', 'S1', NULL, NULL, 'coordinator', 'review', 'coordinator_digest', 'PG AI', 'Body', '[]', NULL, 'open', NULL, NULL, NULL, NULL, NULL, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
    INSERT INTO "public"."pier_briefing_memories" VALUES ('pg-m1', 'admin', 'rule1', 'PG Rule', 'Keep quiet', 'admin', '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
  `);
  const pgMigrated = new PostgresBriefingStore(createPgliteContext(pgV1, 'public'));
  await pgMigrated.init();
  t.after(() => pgMigrated.close());
  const pgMigratedCoords = await pgMigrated.listCoordinators('admin');
  assert.equal(pgMigratedCoords.length, 1);
  assert.equal(pgMigratedCoords[0]!.id, 'legacy-admin');
  assert.equal(pgMigratedCoords[0]!.coordinatorSessionId, 'pg-legacy-sess');
  assert.equal((await pgMigrated.getItem('admin', 'pg-det'))?.coordinatorId, undefined);
  assert.equal((await pgMigrated.getItem('admin', 'pg-ai'))?.coordinatorId, 'legacy-admin');
  assert.equal((await pgMigrated.listMemories('admin', 'legacy-admin')).length, 1);
  assert.equal(
    (await pgMigrated.getOwnerPrefs('admin')).overviewEnabled,
    true,
    'PG v1->v2->v3 must backfill overviewEnabled=true for existing coordinator owners',
  );

  // Smooth v2 -> v3 PostgreSQL (PGlite) migration test
  const pgV2 = new PGlite();
  t.after(() => pgV2.close());
  await pgV2.exec(`
    CREATE TABLE "public"."pier_plugin_migrations" (
      plugin_id TEXT NOT NULL, version INTEGER NOT NULL, name TEXT NOT NULL,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY (plugin_id, version)
    );
    INSERT INTO "public"."pier_plugin_migrations" (plugin_id, version, name)
    VALUES ('briefing', 1, '001_briefing_initial'), ('briefing', 2, '002_briefing_multi_coordinator');
    CREATE TABLE "public"."pier_briefing_owner_prefs" (
      owner_id TEXT PRIMARY KEY, hint_dismissed_at TEXT, default_coordinator_id TEXT, updated_at TEXT NOT NULL
    );
    CREATE TABLE "public"."pier_briefing_coordinators" (
      id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, name TEXT NOT NULL, enabled BOOLEAN NOT NULL DEFAULT TRUE,
      scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}', coordinator_session_id TEXT,
      deterministic_only BOOLEAN NOT NULL DEFAULT FALSE, default_prompt TEXT NOT NULL,
      debounce_seconds INTEGER NOT NULL DEFAULT 300, morning_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      morning_time TEXT NOT NULL DEFAULT '09:30', evening_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      evening_time TEXT NOT NULL DEFAULT '21:30', custom_cron TEXT, timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled BOOLEAN NOT NULL DEFAULT FALSE, last_digest_at TEXT,
      last_digest_status TEXT NOT NULL DEFAULT 'idle', last_digest_error TEXT,
      last_digest_error_code TEXT, consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    );
    INSERT INTO "public"."pier_briefing_owner_prefs" VALUES ('fresh-user', NULL, NULL, '2026-12-01T00:00:00Z');
    INSERT INTO "public"."pier_briefing_owner_prefs" VALUES ('legacy-user', NULL, 'c1', '2026-12-01T00:00:00Z');
    INSERT INTO "public"."pier_briefing_coordinators" (id, owner_id, name, default_prompt, created_at, updated_at)
    VALUES ('c1', 'legacy-user', 'PG Legacy Coord', 'Prompt', '2026-12-01T00:00:00Z', '2026-12-02T00:00:00Z');
  `);
  const pgV2Migrated = new PostgresBriefingStore(createPgliteContext(pgV2, 'public'));
  await pgV2Migrated.init();
  t.after(() => pgV2Migrated.close());
  assert.equal((await pgV2Migrated.getOwnerPrefs('legacy-user')).overviewEnabled, true);
  assert.equal((await pgV2Migrated.getOwnerPrefs('fresh-user')).overviewEnabled, false);
});

test('Deterministic overdue-backlog hint enforces >=2 independent tracks & >=30m threshold, excludes managed children, and DEFAULT_BRIEFING_PROMPT includes memory ownership guidance', async (t) => {
  assert.match(
    DEFAULT_BRIEFING_PROMPT,
    /记忆归属：跨事项的全局偏好与统筹原则记在总览自身记忆里；具体属于某个事项的业务事实或决策优先交由对应事项主控记入该事项记忆/,
  );

  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-backlog-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  let attentionItems: Array<{
    id: string;
    source: string;
    reason: string;
    severity: 'urgent' | 'warning' | 'info';
    title: string;
    sessionId?: string;
    parentResourceId?: string;
    at: string;
  }> = [];
  const topology = new Map<string, SessionTopologyInfo>([
    ['s-child', { groupId: 'g-a', isManagedChild: true }],
    ['s-same-1', { groupId: 'g-shared', isManagedChild: false }],
    ['s-same-2', { groupId: 'g-shared', isManagedChild: false }],
  ]);

  const fakeHost = {
    stateDir: dir,
    log: () => {},
    getRequestPrincipal: () => ({ role: 'admin', id: 'admin' }),
    authorizeResource: async () => true,
    authorizeSession: async () => true,
    listSessionsForRequest: async () => ({ sessions: [] }),
    listAttention: async () => attentionItems,
    readSessionTopology: async () => topology,
    notifyWorkspaceChange: () => {},
    registerAttentionProvider: () => () => {},
    onEvent: () => () => {},
    onPluginEvent: () => () => {},
    onHumanSend: () => () => {},
  } as unknown as PierPluginServerHost;

  const svc = new BriefingService(fakeHost, store, {
    onboardingBacklogMs: 30 * 60_000,
    now: () => nowMs,
  });

  // 1. Only 1 overdue session (>= 40m) -> does NOT trigger
  attentionItems = [
    {
      id: 'session:s1',
      source: 'core',
      reason: 'waiting-approval',
      severity: 'urgent',
      title: 'S1',
      sessionId: 's1',
      at: new Date(nowMs - 40 * 60_000).toISOString(),
    },
  ];
  let status = await svc.getStatus({});
  assert.equal(status.overviewEnabled, false);
  assert.equal(status.onboardingHint.shouldShow, false);
  assert.equal(status.onboardingHint.waitingCount, 1);

  // 2. 2 sessions but both < 30m (29m) -> does NOT trigger
  attentionItems = [
    {
      id: 'session:s1',
      source: 'core',
      reason: 'waiting-approval',
      severity: 'urgent',
      title: 'S1',
      sessionId: 's1',
      at: new Date(nowMs - 29 * 60_000).toISOString(),
    },
    {
      id: 'session:s2',
      source: 'core',
      reason: 'waiting-input',
      severity: 'urgent',
      title: 'S2',
      sessionId: 's2',
      at: new Date(nowMs - 10 * 60_000).toISOString(),
    },
  ];
  status = await svc.getStatus({});
  assert.equal(status.onboardingHint.shouldShow, false);
  assert.equal(status.onboardingHint.waitingCount, 2);

  // 3. Managed child & briefing self items are excluded; two sessions in same group count as 1 track
  attentionItems = [
    {
      id: 'session:s-same-1',
      source: 'core',
      reason: 'waiting-approval',
      severity: 'urgent',
      title: 'Same 1',
      sessionId: 's-same-1',
      at: new Date(nowMs - 45 * 60_000).toISOString(),
    },
    {
      id: 'session:s-same-2',
      source: 'core',
      reason: 'waiting-input',
      severity: 'urgent',
      title: 'Same 2',
      sessionId: 's-same-2',
      at: new Date(nowMs - 45 * 60_000).toISOString(),
    },
    {
      id: 'session:s-child',
      source: 'core',
      reason: 'waiting-approval',
      severity: 'urgent',
      title: 'Managed Child',
      sessionId: 's-child',
      at: new Date(nowMs - 50 * 60_000).toISOString(),
    },
    {
      id: 'plugin:briefing:item:b1',
      source: 'briefing',
      reason: 'coordinator_digest',
      severity: 'urgent',
      title: 'Self item',
      sessionId: 's-other',
      at: new Date(nowMs - 50 * 60_000).toISOString(),
    },
  ];
  status = await svc.getStatus({});
  assert.equal(status.onboardingHint.shouldShow, false);
  assert.equal(status.onboardingHint.waitingCount, 1);

  // 4. 2 independent tracks with oldest >= 30m -> records backlog telemetry,
  //    but proactive onboarding banner remains suppressed (shouldShow === false).
  attentionItems = [
    {
      id: 'session:s1',
      source: 'core',
      reason: 'waiting-approval',
      severity: 'urgent',
      title: 'S1',
      sessionId: 's1',
      at: new Date(nowMs - 30 * 60_000).toISOString(),
    },
    {
      id: 'session:s2',
      source: 'core',
      reason: 'waiting-input',
      severity: 'urgent',
      title: 'S2',
      sessionId: 's2',
      at: new Date(nowMs - 5 * 60_000).toISOString(),
    },
  ];
  status = await svc.getStatus({});
  assert.equal(status.onboardingHint.shouldShow, false);
  assert.equal(status.onboardingHint.reason, 'attention_backlog_overdue');
  assert.equal(status.onboardingHint.waitingCount, 2);
  assert.equal(status.onboardingHint.oldestWaitingMs, 30 * 60_000);

  // 5. Dismiss & reset persist flags, while proactive shouldShow stays false
  const dismissed = await svc.dismissOnboardingHint({});
  assert.equal(dismissed.onboardingHint.shouldShow, false);
  assert.equal(dismissed.onboardingHint.dismissed, true);
  const reset = await svc.resetOnboardingHint({});
  assert.equal(reset.onboardingHint.shouldShow, false);
  assert.equal(reset.onboardingHint.dismissed, false);

  // 6. Activate Overview sets overviewEnabled=true without creating any coordinator, and keeps hint hidden
  const activated = await svc.activateOverview({});
  assert.equal(activated.overviewEnabled, true);
  assert.equal(activated.coordinators.length, 0);
  assert.equal(activated.onboardingHint.shouldShow, false);

  // 7. Visibility toggle hides again without restart and never re-shows proactive hint
  const hidden = await svc.setOverviewVisibility({}, false);
  assert.equal(hidden.overviewEnabled, false);
  assert.equal(hidden.onboardingHint.shouldShow, false);
});

test('Default 0-coordinator has zero timers & zero soft-event reads, while multi-instance scope routing (with ancestorGroupIds) and A/B anti-recursion work cleanly', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-collector-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coordASession = 'codex.aaaa.coord-a';
  const coordBSession = 'codex.aaaa.coord-b';
  const subXLead = 'codex.aaaa.subx-lead';
  const groupYLead = 'codex.aaaa.groupy-lead';
  const standaloneSess = 'codex.aaaa.standalone';
  const childSess = 'codex.aaaa.child';
  const archivedSess = 'codex.aaaa.archived';

  const topology = new Map<string, SessionTopologyInfo>([
    [
      subXLead,
      {
        groupId: 'grp-x-child',
        groupTitle: 'Core Subtask',
        ancestorGroupIds: ['grp-x-parent'],
        role: 'lead',
        isManagedChild: false,
      },
    ],
    [groupYLead, { groupId: 'grp-y', groupTitle: 'Ops Line', role: 'lead', isManagedChild: false }],
    [
      childSess,
      {
        groupId: 'grp-x-child',
        groupTitle: 'Core Subtask',
        ancestorGroupIds: ['grp-x-parent'],
        role: 'managed_child',
        isManagedChild: true,
      },
    ],
  ]);

  const hugeConclusion = '完成阶段性重构。'.repeat(500);
  let readSessionCalls = 0;

  const stubHost = {
    stateDir: dir,
    options: {},
    onEvent: () => () => {},
    onPluginEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    async readSessionTopology() {
      return topology;
    },
    async listSessions() {
      return {
        sessions: [
          {
            id: coordASession,
            agent: 'codex',
            title: 'Coord A',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: coordBSession,
            agent: 'codex',
            title: 'Coord B',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: subXLead,
            agent: 'codex',
            title: 'SubX Lead',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: groupYLead,
            agent: 'codex',
            title: 'GroupY Lead',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: standaloneSess,
            agent: 'codex',
            title: 'Solo Chat',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: childSess,
            agent: 'codex',
            title: 'Managed Worker',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: archivedSess,
            agent: 'codex',
            title: 'Archived',
            cwd: '/tmp',
            archived: true,
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      };
    },
    async readSession(sessionId: string) {
      readSessionCalls += 1;
      return {
        session: {
          id: sessionId,
          agent: 'codex',
          title: sessionId,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
        },
        access: { mode: 'reply' as const },
        messages: [
          { id: 'm1', turnId: 'turn-1', role: 'user' as const, text: 'Run' },
          { id: 'm2', turnId: 'turn-1', role: 'assistant' as const, text: hugeConclusion },
        ],
      };
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const coordCompletedHits: Array<{ coordinatorId: string; sessionId: string }> = [];
  const collector = new BriefingCollector(stubHost, store, {
    onCoordinatorTurnCompleted: (_ownerId, coordinatorId, sessionId) => {
      coordCompletedHits.push({ coordinatorId, sessionId });
    },
  });
  const scheduler = new BriefingScheduler(store, { onTriggerDigest: async () => {} });
  await scheduler.start();
  t.after(() => scheduler.stop());

  const mkEvent = (
    cursor: number,
    source: 'native' | 'plugin',
    type: PierEvent['type'],
    sessionId: string,
    payload: Record<string, unknown>,
  ): PierEvent => ({
    cursor,
    source,
    type,
    sessionId,
    agent: 'codex',
    observedAt: new Date().toISOString(),
    payload,
  });

  // 1. Default 0-coordinator mode: 0 timers, 0 readSession on turn.completed, hard events still work!
  assert.equal(scheduler.activeTimerCount(), 0);
  await collector.handleNativeEvent(
    mkEvent(1, 'native', 'turn.completed', subXLead, { turnId: 't-zero' }),
  );
  assert.equal(readSessionCalls, 0);

  await collector.handleNativeEvent(
    mkEvent(2, 'native', 'approval.requested', subXLead, { title: 'Run migration' }),
  );
  assert.equal(store.countItems('admin', { source: 'deterministic' }).urgent, 1);
  await collector.handleHumanSend(subXLead);
  assert.equal(store.countItems('admin', { source: 'deterministic' }).urgent, 0);

  // 2. Create 3 coordinators: A (parent group X incl. descendants), B (group Y), C (standalone, disabled!)
  const nowIso = new Date().toISOString();
  store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-a',
      ownerId: 'admin',
      name: 'Core Coord',
      scope: { kind: 'groups', groupIds: ['grp-x-parent'], includeDescendants: true },
      nowIso,
    }),
    coordinatorSessionId: coordASession,
  });
  store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-b',
      ownerId: 'admin',
      name: 'Ops Coord',
      scope: { kind: 'groups', groupIds: ['grp-y'], includeDescendants: true },
      nowIso,
    }),
    coordinatorSessionId: coordBSession,
  });
  store.saveCoordinator({
    ...createDefaultBriefingCoordinator({
      id: 'coord-c',
      ownerId: 'admin',
      name: 'Paused Solo Coord',
      enabled: false,
      scope: { kind: 'standalone' },
      nowIso,
    }),
    morningEnabled: true,
    morningTime: '09:30',
  });
  await scheduler.rescheduleCoordinator('admin', 'coord-c');
  assert.equal(scheduler.activeTimerCount(), 0, 'Disabled coordinator must arm 0 timers');

  // 3. Anti-recursion across ALL coordinator instances: Coord A & Coord B events NEVER buffer into each other!
  await collector.handleNativeEvent(
    mkEvent(3, 'native', 'turn.completed', coordASession, { turnId: 'tc-a' }),
  );
  await collector.handleNativeEvent(
    mkEvent(4, 'native', 'turn.completed', coordBSession, { turnId: 'tc-b' }),
  );
  await collector.handleNativeEvent(
    mkEvent(5, 'native', 'approval.requested', coordASession, { title: 'Self approval' }),
  );
  assert.equal(coordCompletedHits.length, 2);
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-a'), 0);
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-b'), 0);
  assert.equal(store.countItems('admin').urgent, 0);

  // 4. Managed child, archived, and disabled coordinator scope are skipped
  await collector.handleNativeEvent(
    mkEvent(6, 'native', 'turn.completed', childSess, { turnId: 't-child' }),
  );
  await collector.handleNativeEvent(
    mkEvent(7, 'native', 'turn.completed', archivedSess, { turnId: 't-arch' }),
  );
  await collector.handleNativeEvent(
    mkEvent(8, 'native', 'turn.completed', standaloneSess, { turnId: 't-solo' }),
  );
  assert.equal(readSessionCalls, 0);

  // 5. Child group X turn.completed routes ONLY to Coord A (via ancestorGroupIds) with <=2KB truncation & watermark dedupe!
  await collector.handleNativeEvent(
    mkEvent(9, 'native', 'turn.completed', subXLead, { turnId: 'turn-1' }),
  );
  await collector.handleNativeEvent(
    mkEvent(10, 'native', 'turn.completed', subXLead, { turnId: 'turn-1' }),
  );
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-a'), 1);
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-b'), 0);
  const bufA = store.listUnconsumedBuffer('admin', 'coord-a');
  assert.ok(Buffer.byteLength(bufA[0]!.excerpt, 'utf8') <= 2052);
  assert.ok(truncateUtf8(hugeConclusion, 2048).endsWith('…'));

  // 6. Group Y turn.completed routes ONLY to Coord B!
  await collector.handleNativeEvent(
    mkEvent(11, 'native', 'turn.completed', groupYLead, { turnId: 'turn-y1' }),
  );
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-a'), 1);
  assert.equal(store.countUnconsumedBuffer('admin', 'coord-b'), 1);
});

test('Layer 2 per-coordinator digest runner supports 0-model mode, fail-visible degradation, structured parsing, and scoped notifications', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-digest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const coordSessionId = 'codex.aaaa.coord';
  const workId = 'codex.aaaa.work';
  const emittedEvents: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  let shouldFailSend = false;

  const coordReply = [
    '已完成增量梳理：',
    '```json',
    JSON.stringify({
      items: [
        {
          dedupeKey: 'coord:work:release',
          sessionId: workId,
          priority: 'urgent',
          title: '确认灰度发布比例',
          summary: '集成测试全部通过，请选择灰度比例',
          suggestedOptions: ['方案 A：先放 10%', '方案 B：直接全量'],
          recommendedAction: '推荐方案 A',
        },
        {
          dedupeKey: 'coord:work:progress',
          sessionId: workId,
          priority: 'digest',
          title: '依赖清理进度同步',
          summary: '无须人工操作',
        },
      ],
      autoHandled: [
        { sessionId: workId, action: 'auto_docs_sync', summary: '依据策略记忆自动推进纯文档同步' },
      ],
    }),
    '```',
  ].join('\n');
  assert.ok(parseCoordinatorDigestPayload(coordReply));

  let coordMessages = [{ id: 'init-1', turnId: 't0', role: 'assistant' as const, text: 'Ready' }];
  const stubHost = {
    stateDir: dir,
    options: {},
    onEvent: () => () => {},
    onPluginEvent: () => () => {},
    onHumanSend: () => () => {},
    onHumanSendLifecycle: () => () => {},
    async listSessions() {
      return {
        sessions: [
          {
            id: coordSessionId,
            agent: 'codex',
            title: 'Coordinator',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
          {
            id: workId,
            agent: 'codex',
            title: 'Release Lead',
            cwd: '/tmp',
            updatedAt: new Date().toISOString(),
            activity: { state: 'idle' as const },
          },
        ],
        issues: [],
      };
    },
    async readSession(sessionId: string) {
      return {
        session: {
          id: sessionId,
          agent: 'codex',
          title: sessionId,
          cwd: '/tmp',
          updatedAt: new Date().toISOString(),
          activity: { state: 'idle' as const },
        },
        access: { mode: 'reply' as const },
        messages: coordMessages,
      };
    },
    async sendSystemMessage(sessionId: string) {
      if (shouldFailSend) throw new PierError('provider_down', 'Upstream model gateway 503', 503);
      coordMessages = [
        ...coordMessages,
        {
          id: `reply-${Date.now()}`,
          turnId: 't-digest',
          role: 'assistant' as const,
          text: coordReply,
        },
      ];
      return { sessionId, requestId: 'req-1', delivery: 'start' as const };
    },
    emitPluginEvent(ev: { type: string; payload?: Record<string, unknown> }) {
      emittedEvents.push(ev);
    },
    log() {},
  } as unknown as PierPluginServerHost;

  const nowIso = new Date().toISOString();
  const coord = store.saveCoordinator(
    createDefaultBriefingCoordinator({ id: 'c1', ownerId: 'admin', name: '全局总控', nowIso }),
  );
  const collector = new BriefingCollector(stubHost, store);
  const runner = new BriefingDigestRunner(stubHost, store, collector, { digestTimeoutMs: 2000 });
  t.after(() => runner.close());

  store.upsertItem({
    ownerId: 'admin',
    coordinatorId: GLOBAL_COORDINATOR_ID,
    dedupeKey: 'det:failed:work',
    sessionId: workId,
    sessionTitle: 'Release Lead',
    source: 'deterministic',
    priority: 'failed',
    reason: 'turn.failed',
    title: 'Build failed',
    summary: 'Rate limit exceeded',
  });
  store.appendBuffer({
    ownerId: 'admin',
    coordinatorId: coord.id,
    sessionId: workId,
    sessionTitle: 'Release Lead',
    turnId: 't-work-1',
    excerpt: 'Tests passed, awaiting canary decision.',
    eventAt: nowIso,
  });

  // 1. Unbound coordinator fails visibly without losing buffer or deterministic items
  const failUnbound = await runner.runDigest('admin', coord.id, 'manual', { force: true });
  assert.equal(failUnbound.ok, false);
  assert.equal(failUnbound.errorCode, 'coordinator_not_configured');
  assert.equal(store.countUnconsumedBuffer('admin', coord.id), 1);
  assert.equal(store.countItems('admin').failed, 1);

  // 2. Deterministic-only (0-model) succeeds cleanly with 0 model calls
  store.saveCoordinator({ ...coord, deterministicOnly: true });
  const detResult = await runner.runDigest('admin', coord.id, 'manual', { force: true });
  assert.equal(detResult.ok, true);
  assert.equal(detResult.deterministicOnly, true);

  // 3. Bind coordinator + simulate model channel outage -> fail-visible error
  store.saveCoordinator({
    ...coord,
    deterministicOnly: false,
    coordinatorSessionId: coordSessionId,
    notifyDigestEnabled: true,
  });
  shouldFailSend = true;
  const failOutage = await runner.runDigest('admin', coord.id, 'manual', { force: true });
  assert.equal(failOutage.ok, false);
  assert.equal(failOutage.errorCode, 'provider_down');
  assert.equal(store.getDigestState('admin', coord.id).consecutiveFailures, 1);
  assert.equal(store.getCoordinator('admin', coord.id)?.lastDigestStatus, 'error');

  // 4. Recover -> morning digest parses JSON, writes isolated items/audits, consumes buffer, emits event!
  shouldFailSend = false;
  const okResult = await runner.runDigest('admin', coord.id, 'morning', { force: true });
  assert.equal(okResult.ok, true);
  assert.equal(okResult.persistedItemsCount, 2);
  assert.equal(okResult.autoHandledCount, 1);
  assert.equal(okResult.consumedBufferCount, 1);
  assert.equal(store.countUnconsumedBuffer('admin', coord.id), 0);
  assert.equal(store.listAudits('admin', coord.id).length, 1);
  assert.equal(emittedEvents.length, 1);
  assert.equal(emittedEvents[0]!.type, 'briefing.digest_ready');
  assert.equal(emittedEvents[0]!.payload?.coordinatorId, coord.id);

  // Verify per-coordinator scheduler debounce arming
  const scheduler = new BriefingScheduler(store, { onTriggerDigest: async () => {} });
  t.after(() => scheduler.stop());
  assert.equal(scheduler.hasPendingDebounce(coord.id), false);
  await scheduler.notifyBufferAppended('admin', coord.id);
  assert.equal(scheduler.hasPendingDebounce(coord.id), true);
  scheduler.cancelDebounce(coord.id);
  assert.equal(scheduler.hasPendingDebounce(coord.id), false);
});

test('Full HTTP + MCP + CLI + Multi-instance CRUD + Progressive Hint + Matters subtree + Multi-tenant isolation', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-int-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const delivered: Array<{ nativeId: string; text: string }> = [];
  const sessions: NativeSession[] = [
    {
      nativeId: 's-parent-x',
      title: 'Parent X Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 's-child-x',
      title: 'Child X Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'waiting-approval' },
    },
    {
      nativeId: 's-group-y',
      title: 'Group Y Lead',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 's-coord-x',
      title: 'Core Coordinator',
      cwd: dir,
      updatedAt: new Date().toISOString(),
      activity: { state: 'idle' },
    },
  ];
  const adapter: Adapter = {
    agent: 'codex',
    async list() {
      return [...sessions];
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return {
        session,
        access: { mode: 'reply' },
        messages: [
          { id: 'm1', turnId: 't1', role: 'user', text: 'start' },
          { id: 'm2', turnId: 't1', role: 'assistant', text: 'ready' },
        ],
      };
    },
    async send(nativeId, text) {
      await this.lookup(nativeId);
      delivered.push({ nativeId, text });
      return { nativeId };
    },
    async create(cwd, text) {
      const nativeId = `created-${sessions.length + 1}`;
      sessions.push({
        nativeId,
        title: text.slice(0, 32),
        cwd,
        updatedAt: new Date().toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const service = new PierService(
    [{ adapter, source: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa' }],
    () => true,
  );
  const server = buildServer({
    journal,
    service,
    plugins: [createMattersPlugin(), createBriefingPlugin({ digestTimeoutMs: 1000 })],
    policy: {
      resolvePrincipal: (req) => {
        if (req.headers.authorization === 'Bearer user-a') return { role: 'user', id: 'user-a' };
        if (req.headers.authorization === 'Bearer user-b') return { role: 'user', id: 'user-b' };
        return undefined;
      },
      authorizeResource: async (principal, _action, resource) =>
        principal.role === 'admin' || resource.ownerId === principal.id,
      authorizeSession: async (principal, _action, ctx) =>
        principal.role === 'admin' ||
        (principal.id === 'user-a' && ctx.sessionId.endsWith('s-parent-x')),
    },
  });
  t.after(() => server.close());
  const baseUrl = await server.listen({ host: '127.0.0.1', port: 0 });
  const adminHeaders = { authorization: `Bearer ${journal.token}` };

  const catalog = (
    await server.inject({ method: 'GET', url: '/api/sessions', headers: adminHeaders })
  ).json<{ sessions: Array<{ id: string; title: string }> }>();
  const parentXSess = catalog.sessions.find((s) => s.title === 'Parent X Lead')!.id;
  const childXSess = catalog.sessions.find((s) => s.title === 'Child X Lead')!.id;
  const groupYSess = catalog.sessions.find((s) => s.title === 'Group Y Lead')!.id;
  const coordXSess = catalog.sessions.find((s) => s.title === 'Core Coordinator')!.id;

  // 1. Default state: overview hidden, 0 coordinators, hint not yet triggered
  const initialStatus = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/status',
      headers: adminHeaders,
    })
  ).json<{
    overviewEnabled: boolean;
    coordinators: unknown[];
    onboardingHint: { shouldShow: boolean; waitingCount: number; dismissed: boolean };
  }>();
  assert.equal(initialStatus.overviewEnabled, false);
  assert.equal(initialStatus.coordinators.length, 0);
  assert.equal(initialStatus.onboardingHint.shouldShow, false);

  // 2. Create 3 Matters (Parent X -> Child X, plus Matter Y) and assign sessions
  const mParentX = (
    await server.inject({
      method: 'POST',
      url: '/api/matters',
      headers: adminHeaders,
      payload: { title: 'Parent Platform X' },
    })
  ).json<{ id: string }>().id;
  const mChildX = (
    await server.inject({
      method: 'POST',
      url: '/api/matters',
      headers: adminHeaders,
      payload: { title: 'Child Submodule X', parentId: mParentX },
    })
  ).json<{ id: string }>().id;
  const mGroupY = (
    await server.inject({
      method: 'POST',
      url: '/api/matters',
      headers: adminHeaders,
      payload: { title: 'Operations Line Y' },
    })
  ).json<{ id: string }>().id;

  await server.inject({
    method: 'POST',
    url: `/api/matters/${mParentX}/sessions`,
    headers: adminHeaders,
    payload: { sessionId: parentXSess, role: 'coordinator' },
  });
  await server.inject({
    method: 'POST',
    url: `/api/matters/${mChildX}/sessions`,
    headers: adminHeaders,
    payload: { sessionId: childXSess, role: 'coordinator' },
  });
  await server.inject({
    method: 'POST',
    url: `/api/matters/${mGroupY}/sessions`,
    headers: adminHeaders,
    payload: { sessionId: groupYSess, role: 'coordinator' },
  });

  // Merely having 3 groups without >=2 overdue waiting sessions must NOT trigger onboarding hint
  const hintStatus = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/status',
      headers: adminHeaders,
    })
  ).json<{
    overviewEnabled: boolean;
    onboardingHint: { shouldShow: boolean; waitingCount: number; reason?: string };
    availableGroups: Array<{ id: string; parentId?: string }>;
  }>();
  assert.equal(hintStatus.overviewEnabled, false);
  assert.equal(hintStatus.onboardingHint.shouldShow, false);
  assert.equal(
    hintStatus.availableGroups.find((g) => g.id === mChildX)?.parentId,
    mParentX,
    'Matters topology must expose parentId via ancestorGroupIds',
  );

  // Activate & toggle visibility via HTTP + dismiss/reset hint
  const activateRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/onboarding/activate',
    headers: adminHeaders,
    payload: {},
  });
  assert.equal(activateRes.statusCode, 200);
  assert.equal(activateRes.json<{ overviewEnabled: boolean }>().overviewEnabled, true);
  assert.equal(activateRes.json<{ coordinators: unknown[] }>().coordinators.length, 0);

  const hideRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/onboarding/visibility',
    headers: adminHeaders,
    payload: { enabled: false },
  });
  assert.equal(hideRes.statusCode, 200);
  assert.equal(hideRes.json<{ overviewEnabled: boolean }>().overviewEnabled, false);

  // Dismiss hint -> persists across status refreshes, reset-hint clears it
  const dismissRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/onboarding/dismiss',
    headers: adminHeaders,
    payload: {},
  });
  assert.equal(dismissRes.statusCode, 200);
  const afterDismiss = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/status',
      headers: adminHeaders,
    })
  ).json<{ onboardingHint: { shouldShow: boolean; dismissed: boolean } }>();
  assert.equal(afterDismiss.onboardingHint.shouldShow, false);
  assert.equal(afterDismiss.onboardingHint.dismissed, true);

  const resetRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/onboarding/reset-hint',
    headers: adminHeaders,
    payload: {},
  });
  assert.equal(resetRes.statusCode, 200);
  assert.equal(
    resetRes.json<{ onboardingHint: { dismissed: boolean } }>().onboardingHint.dismissed,
    false,
  );

  // 3. Create 2 independent scoped coordinators: Coord X (Parent X incl. descendants) & Coord Y (Group Y)
  const coordXRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinators',
    headers: adminHeaders,
    payload: {
      name: '研发线总控',
      scope: { kind: 'groups', groupIds: [mParentX], includeDescendants: true },
      coordinatorSessionId: coordXSess,
      morningEnabled: true,
      morningTime: '09:30',
    },
  });
  assert.equal(coordXRes.statusCode, 200);
  const coordXId = coordXRes.json<{ coordinator: { id: string } }>().coordinator.id;

  const coordYRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinators',
    headers: adminHeaders,
    payload: {
      name: '运营线总控',
      scope: { kind: 'groups', groupIds: [mGroupY], includeDescendants: true },
    },
  });
  assert.equal(coordYRes.statusCode, 200);
  const coordYId = coordYRes.json<{ coordinator: { id: string } }>().coordinator.id;

  // Trigger deterministic reconcile (childXSess is waiting-approval in mChildX -> under mParentX subtree!)
  await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/digest',
    headers: adminHeaders,
    payload: { coordinatorId: coordYId, force: true },
  });

  // Verify deterministic item from Child X projects into Coord X (via ancestorGroupIds), NOT into Coord Y!
  const itemsInX = (
    await server.inject({
      method: 'GET',
      url: `/api/plugins/briefing/items?coordinatorId=${coordXId}`,
      headers: adminHeaders,
    })
  ).json<{ items: Array<{ sessionId: string; source: string }> }>().items;
  const itemsInY = (
    await server.inject({
      method: 'GET',
      url: `/api/plugins/briefing/items?coordinatorId=${coordYId}`,
      headers: adminHeaders,
    })
  ).json<{ items: Array<{ sessionId: string; source: string }> }>().items;
  assert.ok(itemsInX.some((i) => i.sessionId === childXSess && i.source === 'deterministic'));
  assert.equal(
    itemsInY.some((i) => i.sessionId === childXSess),
    false,
  );

  // Upsert coordinator item + per-coordinator memory via MCP tools
  const mcpUpsert = await server.inject({
    method: 'POST',
    url: '/api/agent/tools/briefing_upsert_item',
    headers: adminHeaders,
    payload: {
      coordinatorId: coordXId,
      dedupeKey: 'coord:checkout:1',
      sessionId: parentXSess,
      priority: 'urgent',
      title: '支付网关方案拍板',
      summary: '请在方案 A 与方案 B 中选择',
      suggestedOptions: ['方案 A', '方案 B'],
    },
  });
  assert.equal(mcpUpsert.statusCode, 200);
  const itemId = mcpUpsert.json<{ item: { id: string } }>().item.id;

  await server.inject({
    method: 'PUT',
    url: `/api/plugins/briefing/memories/policy?coordinatorId=${coordXId}`,
    headers: adminHeaders,
    payload: { title: 'Core Policy', content: 'Only core rules' },
  });
  const memY = (
    await server.inject({
      method: 'GET',
      url: `/api/plugins/briefing/memories?coordinatorId=${coordYId}`,
      headers: adminHeaders,
    })
  ).json<{ memories: unknown[] }>().memories;
  assert.equal(memY.length, 0, 'Coord Y must NOT see Coord X memories');

  // 4. Multi-tenant isolation: user-b cannot read/modify admin's coordinators or items
  const userBCoords = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/coordinators',
      headers: { authorization: 'Bearer user-b' },
    })
  ).json<{ coordinators: unknown[] }>().coordinators;
  assert.equal(userBCoords.length, 0);
  assert.equal(
    (
      await server.inject({
        method: 'DELETE',
        url: `/api/plugins/briefing/coordinators/${coordXId}`,
        headers: { authorization: 'Bearer user-b' },
      })
    ).statusCode,
    404,
  );
  assert.equal(
    (
      await server.inject({
        method: 'POST',
        url: `/api/plugins/briefing/items/${itemId}/reply`,
        headers: { authorization: 'Bearer user-b' },
        payload: { text: 'hijack' },
      })
    ).statusCode,
    404,
  );
  const unauthRes = await server.inject({ method: 'GET', url: '/api/plugins/briefing/status' });
  assert.ok(unauthRes.statusCode === 401 || unauthRes.statusCode === 403);

  // 5. Inline reply & coordinator chat
  const replyRes = await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${itemId}/reply`,
    headers: adminHeaders,
    payload: { text: '方案 A', requestId: 'req-inline-1' },
  });
  assert.equal(replyRes.statusCode, 200);
  assert.ok(delivered.some((d) => d.nativeId === 's-parent-x' && d.text.includes('方案 A')));

  const chatRes = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinator/chat',
    headers: adminHeaders,
    payload: { coordinatorId: coordXId, text: '1 按方案 A 发下去' },
  });
  assert.equal(chatRes.statusCode, 200);
  assert.ok(delivered.some((d) => d.nativeId === 's-coord-x'));

  // 6. Real CLI subprocess parity smoke test
  const cliEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PIER_PORT: new URL(baseUrl).port,
    PIER_TOKEN: journal.token,
    PIER_STATE_DIR: dir,
    PIER_PLUGINS: resolve('plugins/briefing'),
  };
  const listCli = await execFileAsync(
    process.execPath,
    [cliEntry, 'briefing', 'coordinator', 'list', '--json'],
    { env: cliEnv },
  );
  const parsedList = JSON.parse(listCli.stdout) as { coordinators: Array<{ id: string }> };
  assert.equal(parsedList.coordinators.length, 2);

  const createCli = await execFileAsync(
    process.execPath,
    [
      cliEntry,
      'briefing',
      'coordinator',
      'create',
      '--name',
      '独立会话总控',
      '--scope',
      'standalone',
      '--json',
    ],
    { env: cliEnv },
  );
  const createdCliId = (JSON.parse(createCli.stdout) as { coordinator: { id: string } }).coordinator
    .id;
  await execFileAsync(
    process.execPath,
    [cliEntry, 'briefing', 'coordinator', 'delete', createdCliId, '--json'],
    { env: cliEnv },
  );

  assert.equal(typeof BriefingService, 'function');
  assert.equal(typeof DEFAULT_BRIEFING_PROMPT, 'string');
});

test('Cold-start activateOverview immediately reconciles live /api/attention backlog, preserves Matters needs-human, is diff-only idempotent, respects dismiss until newer incident, and auto-resolves cleared attention', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-reconcile-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  let nowMs = Date.parse('2026-12-24T12:00:00.000Z');
  const sessions: NativeSession[] = [
    {
      nativeId: 's-wait-1',
      title: 'Gateway Release',
      cwd: dir,
      updatedAt: new Date(nowMs - 45 * 60_000).toISOString(),
      activity: { state: 'waiting-approval' },
    },
    {
      nativeId: 's-fail-2',
      title: 'Cron Worker',
      cwd: dir,
      updatedAt: new Date(nowMs - 40 * 60_000).toISOString(),
      activity: { state: 'failed' },
    },
    {
      nativeId: 's-lead',
      title: 'Matter Lead',
      cwd: dir,
      updatedAt: new Date(nowMs - 10 * 60_000).toISOString(),
      activity: { state: 'idle' },
    },
    {
      nativeId: 's-child-escalated',
      title: 'Managed Child Task',
      cwd: dir,
      updatedAt: new Date(nowMs - 35 * 60_000).toISOString(),
      activity: { state: 'waiting-input' },
    },
  ];

  const adapter: Adapter = {
    agent: 'codex',
    supportsPierMcp: true,
    async list() {
      return [...sessions];
    },
    async lookup(nativeId) {
      const found = sessions.find((s) => s.nativeId === nativeId);
      if (!found) throw new PierError('not_found', 'Not found', 404);
      return found;
    },
    async read(nativeId) {
      const session = await this.lookup(nativeId);
      return { session, access: { mode: 'reply' }, messages: [] };
    },
    async send(nativeId) {
      await this.lookup(nativeId);
      return { nativeId };
    },
    async create(cwd, text) {
      const nativeId = `quick-coord-${sessions.length + 1}`;
      sessions.push({
        nativeId,
        title: text.slice(0, 32),
        cwd,
        updatedAt: new Date(nowMs).toISOString(),
        activity: { state: 'idle' },
      });
      return { nativeId };
    },
  };

  const journal = new SendJournal(dir);
  const server = buildServer({
    journal,
    service: new PierService([{ adapter, source: 'codex.aaaaaaaaaaaaaaaaaaaaaaaa' }], () => true),
    plugins: [
      createMattersPlugin(),
      createBriefingPlugin({
        digestTimeoutMs: 1000,
        onboardingBacklogMs: 30 * 60_000,
        now: () => nowMs,
      }),
    ],
  });
  t.after(() => server.close());
  const headers = { authorization: `Bearer ${journal.token}` };

  const catalog = (await server.inject({ method: 'GET', url: '/api/sessions', headers })).json<{
    sessions: Array<{ id: string; title: string }>;
  }>().sessions;
  const wait1Id = catalog.find((s) => s.title === 'Gateway Release')!.id;
  const fail2Id = catalog.find((s) => s.title === 'Cron Worker')!.id;
  const leadId = catalog.find((s) => s.title === 'Matter Lead')!.id;
  const childId = catalog.find((s) => s.title === 'Managed Child Task')!.id;

  // Bind s-lead as coordinator & s-child-escalated as managed child with an explicit needs-human escalation
  const matterId = (
    await server.inject({
      method: 'POST',
      url: '/api/matters',
      headers,
      payload: { title: 'Checkout Revamp' },
    })
  ).json<{ id: string }>().id;
  await server.inject({
    method: 'POST',
    url: `/api/matters/${matterId}/sessions`,
    headers,
    payload: { sessionId: leadId, role: 'coordinator' },
  });
  const delRes = await server.inject({
    method: 'POST',
    url: '/api/matters/delegations',
    headers,
    payload: {
      matterId,
      supervisorSessionId: leadId,
      childSessionId: childId,
      goal: 'Migrate payment webhook',
    },
  });
  assert.equal(delRes.statusCode, 200, delRes.body);
  const delegationId = delRes.json<{ id: string }>().id;
  const escRes = await server.inject({
    method: 'POST',
    url: `/api/matters/delegations/${delegationId}/escalate`,
    headers,
    payload: { reason: '请选择灰度比例：10% 还是 25%' },
  });
  assert.equal(escRes.statusCode, 200, escRes.body);

  // 1. Before activation: backlog is counted, proactive hint stays silent (shouldShow=false),
  //    and steady-state status stays read-only (overviewEnabled=false)
  const preStatus = (
    await server.inject({ method: 'GET', url: '/api/plugins/briefing/status', headers })
  ).json<{
    overviewEnabled: boolean;
    counts: { actionable: number };
    onboardingHint: { shouldShow: boolean; waitingCount: number };
  }>();
  assert.equal(preStatus.overviewEnabled, false);
  assert.equal(preStatus.onboardingHint.shouldShow, false);
  assert.ok(preStatus.onboardingHint.waitingCount >= 3);
  assert.equal(
    preStatus.counts.actionable,
    1,
    'Pre-activation status must not reconcile the 2 cold-start sessions (only the live escalated event is recorded)',
  );

  // 2. Activate Overview (ZERO prior /digest call) -> immediately reconciles all 3 actionable items
  //    (wait1 core approval + fail2 core failed + Matters needs-human escalation; child's core waiting-input skipped!)
  const activated = (
    await server.inject({
      method: 'POST',
      url: '/api/plugins/briefing/onboarding/activate',
      headers,
      payload: {},
    })
  ).json<{
    overviewEnabled: boolean;
    counts: { actionable: number };
    deterministicCounts: { actionable: number };
  }>();
  assert.equal(activated.overviewEnabled, true);
  assert.equal(activated.counts.actionable, 3);
  assert.equal(activated.deterministicCounts.actionable, 3);

  const items1 = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?source=deterministic&status=open',
      headers,
    })
  ).json<{ items: Array<{ id: string; sessionId: string; reason: string; updatedAt: string }> }>()
    .items;
  assert.equal(items1.length, 3);
  assert.ok(items1.some((i) => i.sessionId === wait1Id && i.reason === 'waiting-approval'));
  assert.ok(items1.some((i) => i.sessionId === fail2Id && i.reason === 'failed'));
  assert.ok(
    items1.some((i) => i.sessionId === childId && i.reason === 'needs-human'),
    'Explicit Matters needs-human escalation must stay visible even for managed child sessions',
  );
  assert.equal(
    items1.some((i) => i.sessionId === childId && i.reason === 'waiting-input'),
    false,
    'Managed child core attention must be skipped',
  );

  // 3. Repeated status/list reads perform 0 SQL writes (updatedAt remains identical)
  nowMs += 60_000;
  await server.inject({ method: 'GET', url: '/api/plugins/briefing/status', headers });
  const items2 = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?source=deterministic&status=open',
      headers,
    })
  ).json<{ items: Array<{ id: string; updatedAt: string }> }>().items;
  const byId1 = new Map(items1.map((i) => [i.id, i.updatedAt]));
  for (const row of items2) {
    assert.equal(row.updatedAt, byId1.get(row.id), 'Steady-state reconcile must not rewrite items');
  }

  // 4. Dismiss fail2 -> stays dismissed on same attentionAt watermark
  const failItem = items1.find((i) => i.sessionId === fail2Id)!;
  await server.inject({
    method: 'POST',
    url: `/api/plugins/briefing/items/${failItem.id}/dismiss`,
    headers,
    payload: {},
  });
  const afterDismiss = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?source=deterministic&status=open',
      headers,
    })
  ).json<{ items: Array<{ id: string }> }>().items;
  assert.equal(
    afterDismiss.some((i) => i.id === failItem.id),
    false,
  );

  // 5. Strictly newer failure incident reopens fail2
  nowMs += 5 * 60_000;
  sessions[1] = { ...sessions[1]!, updatedAt: new Date(nowMs).toISOString() };
  await server.inject({ method: 'POST', url: '/api/sessions/refresh', headers });
  const afterNewIncident = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?source=deterministic&status=open',
      headers,
    })
  ).json<{ items: Array<{ id: string; sessionId: string }> }>().items;
  assert.ok(afterNewIncident.some((i) => i.sessionId === fail2Id));

  // 6. External resolution (wait1 transitions back to idle) -> auto-resolves with attention_cleared
  sessions[0] = {
    ...sessions[0]!,
    updatedAt: new Date(nowMs + 1000).toISOString(),
    activity: { state: 'idle' },
  };
  await server.inject({ method: 'POST', url: '/api/sessions/refresh', headers });
  const afterCleared = (
    await server.inject({
      method: 'GET',
      url: '/api/plugins/briefing/items?source=deterministic&status=all',
      headers,
    })
  ).json<{ items: Array<{ sessionId: string; status: string; resolvedBy?: string }> }>().items;
  const resolvedWait1 = afterCleared.find((i) => i.sessionId === wait1Id);
  assert.equal(resolvedWait1?.status, 'resolved');
  assert.equal(resolvedWait1?.resolvedBy, 'attention_cleared');

  // 7. 1-click coordinator creation without explicit cwd succeeds cleanly
  const quickCreate = await server.inject({
    method: 'POST',
    url: '/api/plugins/briefing/coordinator/create',
    headers,
    payload: { agent: 'codex' },
  });
  assert.equal(quickCreate.statusCode, 200);
  const quickBody = quickCreate.json<{
    coordinator: { id: string; coordinatorSessionId?: string };
    sessionId: string;
  }>();
  assert.ok(quickBody.sessionId);
  assert.equal(quickBody.coordinator.coordinatorSessionId, quickBody.sessionId);
});

test('SSD regression guards: listAttention failure never auto-resolves open items, >200 active items still clear stale low-priority synced rows, and quick-create pairs atomic (deviceId, cwd)', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'pier-briefing-ssd-guards-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = new SqliteBriefingStore(dir);
  t.after(() => store.close());

  const nowIso = '2026-12-24T12:00:00.000Z';
  store.saveOwnerPrefs({ ownerId: 'admin', overviewEnabled: true, updatedAt: nowIso });
  const seeded = store.upsertItem({
    ownerId: 'admin',
    coordinatorId: GLOBAL_COORDINATOR_ID,
    dedupeKey: 'det:approval:sess-keep',
    sessionId: 'sess-keep',
    sessionTitle: 'Keep Alive Session',
    source: 'deterministic',
    priority: 'urgent',
    reason: 'waiting-approval',
    title: 'Keep Alive Session · 等待审批',
    summary: 'Waiting',
    metadata: { attentionId: 'session:sess-keep', attentionSource: 'core', attentionAt: nowIso },
  });

  // P1-1: When host.listAttention throws, buildBriefingStatusSnapshot MUST abort reconcile and preserve open items
  const warnings: string[] = [];
  let reconcileCalled = 0;
  const failingHost = {
    getRequestPrincipal: () => ({ role: 'admin', id: 'admin' }),
    listSessionsForRequest: async () => ({ sessions: [], issues: [] }),
    listAttention: async () => {
      throw new Error('directory temporarily unavailable');
    },
    log: (_level: string, event: string) => {
      warnings.push(event);
    },
  } as unknown as PierPluginServerHost;

  const snap = await buildBriefingStatusSnapshot({
    host: failingHost,
    store,
    request: {},
    ownerId: 'admin',
    topology: new Map(),
    nowMs: Date.parse(nowIso),
    reconcileAttention: async () => {
      reconcileCalled += 1;
      return 0;
    },
  });
  assert.equal(reconcileCalled, 0, 'listAttention failure must abort reconciliation completely');
  assert.ok(warnings.includes('pier.briefing.status_attention_read_failed'));
  assert.equal(store.getItem('admin', seeded.id)?.status, 'open');
  assert.equal(snap.counts.actionable, 1);

  // P2: >200 open urgent deterministic items must NOT block clearing a stale lower-priority synced item
  const liveAttention = [];
  for (let i = 0; i < 205; i += 1) {
    const sid = `sess-urgent-${i}`;
    store.upsertItem({
      ownerId: 'admin',
      coordinatorId: GLOBAL_COORDINATOR_ID,
      dedupeKey: `det:approval:${sid}`,
      sessionId: sid,
      sessionTitle: sid,
      source: 'deterministic',
      priority: 'urgent',
      reason: 'waiting-approval',
      title: `${sid} · 等待审批`,
      summary: 'Waiting',
      metadata: { attentionId: `session:${sid}`, attentionSource: 'core', attentionAt: nowIso },
    });
    liveAttention.push({
      id: `session:${sid}`,
      source: 'core' as const,
      reason: 'waiting-approval',
      severity: 'urgent' as const,
      title: sid,
      sessionId: sid,
      at: nowIso,
      dismissible: false,
    });
  }
  const staleFailed = store.upsertItem({
    ownerId: 'admin',
    coordinatorId: GLOBAL_COORDINATOR_ID,
    dedupeKey: 'det:failed:sess-stale-low',
    sessionId: 'sess-stale-low',
    sessionTitle: 'Stale Low Priority',
    source: 'deterministic',
    priority: 'failed',
    reason: 'failed',
    title: 'Stale Low Priority · 执行失败',
    summary: 'Old error',
    metadata: {
      attentionId: 'session:sess-stale-low',
      attentionSource: 'core',
      attentionAt: nowIso,
    },
  });

  const recRes = await reconcileAttentionItems({
    store,
    ownerId: 'admin',
    attentionItems: liveAttention,
    coordSessionIds: new Set(),
    topology: new Map(),
    nowIso,
  });
  assert.ok(recRes.resolved >= 1);
  const clearedRow = store.getItem('admin', staleFailed.id);
  assert.equal(clearedRow?.status, 'resolved');
  assert.equal(clearedRow?.resolvedBy, 'attention_cleared');

  // P1-2: Quick-create resolves atomic (deviceId, cwd) without leaking remote cwd to Hub-local or breaking user principals
  const remoteSess = {
    id: 'remote-1',
    nativeId: 'remote-1',
    agent: 'claude',
    title: 'Remote Work',
    cwd: '/Users/alice/remote-repo',
    updatedAt: nowIso,
    activity: { state: 'idle' as const },
    device: { id: 'dev-mac', name: 'MacBook', online: true },
  };
  const localSess = {
    id: 'local-1',
    nativeId: 'local-1',
    agent: 'claude',
    title: 'Local Work',
    cwd: '/srv/hub-repo',
    updatedAt: nowIso,
    activity: { state: 'idle' as const },
  };
  const devices = [{ id: 'dev-mac', name: 'MacBook', online: true }];

  const adminMixed = resolveQuickCreateTarget({
    sessions: [remoteSess, localSess],
    devices,
    principalRole: 'admin',
    isEn: false,
  });
  assert.equal(adminMixed.canCreate, true);
  assert.equal(adminMixed.deviceId, undefined);
  assert.equal(adminMixed.cwd, '/srv/hub-repo', 'Admin must not leak remote cwd to Hub-local');

  const adminRemoteOnly = resolveQuickCreateTarget({
    sessions: [remoteSess],
    devices,
    principalRole: 'admin',
    isEn: false,
  });
  assert.equal(adminRemoteOnly.canCreate, true);
  assert.equal(adminRemoteOnly.deviceId, 'dev-mac');
  assert.equal(adminRemoteOnly.cwd, '/Users/alice/remote-repo');

  const userWithOnlineDevice = resolveQuickCreateTarget({
    sessions: [remoteSess],
    devices,
    principalRole: 'user',
    isEn: false,
  });
  assert.equal(userWithOnlineDevice.canCreate, true);
  assert.equal(userWithOnlineDevice.deviceId, 'dev-mac');
  assert.equal(userWithOnlineDevice.cwd, '/Users/alice/remote-repo');

  const userOfflineOnly = resolveQuickCreateTarget({
    sessions: [remoteSess],
    devices: [{ id: 'dev-mac', name: 'MacBook', online: false }],
    principalRole: 'user',
    isEn: false,
  });
  assert.equal(userOfflineOnly.canCreate, false);
  assert.ok(userOfflineOnly.blockedReason);
});
