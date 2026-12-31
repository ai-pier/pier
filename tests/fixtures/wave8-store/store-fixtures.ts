import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { PGlite } from '@electric-sql/pglite';
import {
  waitingSignature,
  type Agent,
  type Detail,
  type Session,
  type SessionList,
} from '../../../packages/core/src/index.ts';
import type { PierService } from '../../../packages/core/src/service.ts';
import { initializeEventSchema } from '../../../apps/daemon/src/storage/sqlite-event-schema.ts';
import { sessionSummaryHashV1 } from '../../../apps/daemon/src/storage/observation/summary-format.ts';
import { PostgresEventStorage } from '../../../apps/daemon/src/storage/postgres-events.ts';
import {
  POSTGRES_EVENT_MIGRATION_V2,
  POSTGRES_EVENT_MIGRATION_V6,
  POSTGRES_EVENT_MIGRATION_V8,
  POSTGRES_EVENT_MIGRATION_V9,
  POSTGRES_EVENT_MIGRATION_V10,
  POSTGRES_EVENT_MIGRATION_V22,
  postgresEventTables,
} from '../../../apps/daemon/src/storage/postgres-events-schema.ts';
import {
  POSTGRES_MIGRATIONS,
  runPostgresMigrations,
} from '../../../apps/daemon/src/storage/postgres-schema.ts';
import type { PgRunner } from '../../../apps/daemon/src/storage/postgres.ts';
import type { SqlExecutor } from '../../../apps/daemon/src/storage/types.ts';

export const GENERIC_AGENTS: readonly Agent[] = ['codex', 'claude', 'agy-app'];
export const GENERIC_SOURCES = [
  'source-a',
  'source-b',
  'source-c',
  'source-d',
  'source-e',
  'source-f',
  'source-g',
] as const;

export interface GenerateSessionsOptions {
  baseTimeMs?: number;
  withDeviceVariants?: boolean;
  withArchivedVariants?: boolean;
}

export function generateCatalogSessions(
  count: number,
  options: GenerateSessionsOptions = {},
): Session[] {
  const baseTimeMs = options.baseTimeMs ?? Date.UTC(2026, 11, 20, 8, 0, 0);
  const sessions: Session[] = [];
  for (let i = 0; i < count; i += 1) {
    const agent = GENERIC_AGENTS[i % GENERIC_AGENTS.length]!;
    const source = GENERIC_SOURCES[i % GENERIC_SOURCES.length]!;
    const padded = String(i).padStart(5, '0');
    const updatedAt = new Date(baseTimeMs + i * 1_000).toISOString();
    const id = `${agent}.${source}.s-${padded}`;
    const device =
      options.withDeviceVariants && i % 5 === 0
        ? {
            id: `dev-${i % 3}`,
            name: `Node ${i % 3}`,
            online: i % 10 === 0,
            ...(i % 15 === 0 && {
              maintenance: {
                state: 'upgrading' as const,
                fromVersion: '0.16.51',
                targetVersion: '0.16.54',
                expectedReturnSec: 30,
                at: updatedAt,
              },
            }),
          }
        : undefined;
    const archived =
      options.withArchivedVariants && i % 7 === 0
        ? true
        : options.withArchivedVariants && i % 7 === 1
          ? false
          : undefined;
    sessions.push({
      id,
      nativeId: `s-${padded}`,
      agent,
      title: `Session ${padded} (${source})`,
      cwd: `/workspace/${source}`,
      updatedAt,
      activity: { state: 'idle' },
      ...(device && { device }),
      ...(archived !== undefined && { archived }),
    });
  }
  return sessions;
}

export interface LegacySeedOptions {
  pendingIds?: ReadonlySet<string>;
  summaryFormatOverride?: string;
}

/**
 * Seeds a SQLite `events.sqlite` database in exact v0.16.51 persisted format
 * (`summary = sessionSummaryHashV1(session)`, no `summary_format` key unless overridden).
 */
export function seedV01651SqliteDir(
  dir: string,
  sessions: readonly Session[],
  options: LegacySeedOptions = {},
): void {
  const db = new DatabaseSync(join(dir, 'events.sqlite'));
  try {
    initializeEventSchema(db);
    db.exec('BEGIN IMMEDIATE');
    try {
      const insertObserved = db.prepare(
        `INSERT INTO observed(
           id, cwd, agent, summary, state, wait_signature, seen, pending, fresh,
           pending_reason, pending_generation, pending_content_revision, pending_updated_at
         ) VALUES(?, ?, ?, ?, ?, ?, 1, ?, 0, NULL, 0, NULL, 0)`,
      );
      const insertCatalog = db.prepare('INSERT INTO local_catalog(id, payload) VALUES(?, ?)');
      const insertSource = db.prepare('INSERT OR IGNORE INTO sources(agent) VALUES(?)');
      for (const s of sessions) {
        const pending = options.pendingIds?.has(s.id) ? 1 : 0;
        insertObserved.run(
          s.id,
          s.cwd,
          s.agent,
          sessionSummaryHashV1(s),
          s.activity.state,
          waitingSignature(s.activity.waiting),
          pending,
        );
        insertCatalog.run(s.id, JSON.stringify(s));
        insertSource.run(s.agent);
      }
      const setSetting = db.prepare(
        'INSERT INTO event_settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      );
      setSetting.run('catalog_revision', '1');
      setSetting.run('directory_revision', '1');
      setSetting.run('catalog_completed', '1');
      setSetting.run('catalog_requested', '1');
      setSetting.run('catalog_issues', '[]');
      setSetting.run(
        'catalog_observed_at',
        new Date(Date.UTC(2026, 11, 20, 9, 0, 0)).toISOString(),
      );
      setSetting.run('catalog_reconciled_at', String(Date.UTC(2026, 11, 20, 9, 0, 0)));
      if (options.summaryFormatOverride !== undefined) {
        setSetting.run('summary_format', options.summaryFormatOverride);
      } else {
        db.prepare(
          "DELETE FROM event_settings WHERE key IN ('summary_format', 'summary_migration_cursor', 'summary_migration_stats')",
        ).run();
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}

export interface PgliteEventFixture {
  db: PGlite;
  runner: PgRunner;
  schema: string;
  tables: ReturnType<typeof postgresEventTables>;
  seedV01651(sessions: readonly Session[], options?: LegacySeedOptions): Promise<void>;
  openStorage(): Promise<PostgresEventStorage>;
  close(): Promise<void>;
}

export async function createPgliteEventFixture(schema = 'pier_wave8'): Promise<PgliteEventFixture> {
  const db = new PGlite();
  await db.waitReady;
  const executor: SqlExecutor = {
    query: (sql, params) => db.query(sql, params as never[] | undefined),
  };
  let txChain: Promise<unknown> = Promise.resolve();
  const runner: PgRunner = {
    query: executor.query,
    transaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const run = txChain.then(async () => {
        await db.query('BEGIN');
        try {
          const result = await fn(executor);
          await db.query('COMMIT');
          return result;
        } catch (error) {
          await db.query('ROLLBACK');
          throw error;
        }
      });
      txChain = run.then(
        () => undefined,
        () => undefined,
      );
      return run;
    },
    async withAdvisoryLock<T>(_key: string, fn: () => Promise<T>) {
      return { acquired: true as const, value: await fn() };
    },
    async ping() {
      return true;
    },
    async close() {
      await db.close();
    },
  };
  await runPostgresMigrations((fn) => runner.transaction(fn), schema, [
    ...POSTGRES_MIGRATIONS,
    POSTGRES_EVENT_MIGRATION_V2,
    POSTGRES_EVENT_MIGRATION_V6,
    POSTGRES_EVENT_MIGRATION_V8,
    POSTGRES_EVENT_MIGRATION_V9,
    POSTGRES_EVENT_MIGRATION_V10,
    POSTGRES_EVENT_MIGRATION_V22,
  ]);
  const tables = postgresEventTables(schema);

  return {
    db,
    runner,
    schema,
    tables,
    async seedV01651(sessions: readonly Session[], options: LegacySeedOptions = {}) {
      await runner.transaction(async (tx) => {
        const agents = new Set<string>();
        for (const s of sessions) {
          agents.add(s.agent);
          const pending = Boolean(options.pendingIds?.has(s.id));
          await tx.query(
            `INSERT INTO ${tables.observed}
               (id, cwd, agent, summary, state, wait_signature, seen, pending, fresh)
             VALUES ($1, $2, $3, $4, $5, $6, TRUE, $7, FALSE)
             ON CONFLICT (id) DO UPDATE SET
               summary = EXCLUDED.summary,
               pending = EXCLUDED.pending`,
            [
              s.id,
              s.cwd,
              s.agent,
              sessionSummaryHashV1(s),
              s.activity.state,
              waitingSignature(s.activity.waiting),
              pending,
            ],
          );
          await tx.query(
            `INSERT INTO ${tables.localCatalog} (id, payload) VALUES ($1, $2::jsonb)
             ON CONFLICT (id) DO UPDATE SET payload = EXCLUDED.payload`,
            [s.id, JSON.stringify(s)],
          );
        }
        for (const agent of agents) {
          await tx.query(
            `INSERT INTO ${tables.sources} (agent) VALUES ($1) ON CONFLICT (agent) DO NOTHING`,
            [agent],
          );
        }
        const pairs: Array<[string, string]> = [
          ['catalog_revision', '1'],
          ['directory_revision', '1'],
          ['catalog_completed', '1'],
          ['catalog_requested', '1'],
          ['catalog_issues', '[]'],
          ['catalog_observed_at', new Date(Date.UTC(2026, 11, 20, 9, 0, 0)).toISOString()],
          ['catalog_reconciled_at', String(Date.UTC(2026, 11, 20, 9, 0, 0))],
        ];
        for (const [k, v] of pairs) {
          await tx.query(
            `INSERT INTO ${tables.settings} (key, value) VALUES ($1, $2)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [k, v],
          );
        }
        if (options.summaryFormatOverride !== undefined) {
          await tx.query(
            `INSERT INTO ${tables.settings} (key, value) VALUES ('summary_format', $1)
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [options.summaryFormatOverride],
          );
        } else {
          await tx.query(
            `DELETE FROM ${tables.settings}
              WHERE key IN ('summary_format', 'summary_migration_cursor', 'summary_migration_stats')`,
          );
        }
      });
    },
    async openStorage() {
      const storage = new PostgresEventStorage(runner, tables);
      await storage.init();
      return storage;
    },
    async close() {
      await db.close();
    },
  };
}

export function createMockDirectoryService(
  options: {
    ownershipGeneration?: number;
    visible?: (id: string, cwd: string) => boolean;
    readBoundedLocal?: (id: string, opts?: unknown) => Promise<Detail>;
  } = {},
): PierService {
  let ownershipGen = options.ownershipGeneration ?? 1;
  const mock = {
    agents: [...GENERIC_AGENTS],
    ownershipEnabled: false,
    get ownershipGeneration() {
      return ownershipGen;
    },
    setOwnershipGeneration(next: number) {
      ownershipGen = next;
    },
    async initializeOwnership() {},
    async refreshOwnershipLedger() {},
    visibleRecord(id: string, cwd: string) {
      return options.visible ? options.visible(id, cwd) : true;
    },
    hasPendingVisibilityExclusion() {
      return false;
    },
    mergeCatalog(list: SessionList) {
      return list;
    },
    readBoundedLocal(id: string, opts?: unknown) {
      if (options.readBoundedLocal) return options.readBoundedLocal(id, opts);
      throw new Error(`Unexpected readBoundedLocal(${id})`);
    },
  };
  return mock as unknown as PierService;
}
