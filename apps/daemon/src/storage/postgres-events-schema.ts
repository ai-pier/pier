import {
  qualifiedTable,
  validatePostgresSchema,
  type PostgresMigration,
} from './postgres-schema.ts';

export interface PostgresEventTableNames {
  readonly schema: string;
  readonly sources: string;
  readonly observed: string;
  readonly capabilities: string;
  readonly marks: string;
  readonly historyCheckpoints: string;
  readonly historyWork: string;
  readonly events: string;
  readonly nativeQueue: string;
  readonly settings: string;
  readonly localCatalog: string;
  readonly remoteCursors: string;
  readonly liveMessages: string;
  readonly streamEnds: string;
  readonly liveItems: string;
  readonly liveVersions: string;
  readonly catalogChangeLog: string;
  readonly sourceHealth: string;
}

export function postgresEventTables(rawSchema?: string): PostgresEventTableNames {
  const schema = validatePostgresSchema(rawSchema);
  return {
    schema,
    sources: qualifiedTable(schema, 'pier_event_sources'),
    observed: qualifiedTable(schema, 'pier_event_observed'),
    capabilities: qualifiedTable(schema, 'pier_event_capabilities'),
    marks: qualifiedTable(schema, 'pier_event_marks'),
    historyCheckpoints: qualifiedTable(schema, 'pier_event_history_checkpoints'),
    historyWork: qualifiedTable(schema, 'pier_event_history_work'),
    events: qualifiedTable(schema, 'pier_events'),
    nativeQueue: qualifiedTable(schema, 'pier_event_native_queue'),
    settings: qualifiedTable(schema, 'pier_event_settings'),
    localCatalog: qualifiedTable(schema, 'pier_event_local_catalog'),
    remoteCursors: qualifiedTable(schema, 'pier_event_remote_cursors'),
    liveMessages: qualifiedTable(schema, 'pier_event_live_messages'),
    streamEnds: qualifiedTable(schema, 'pier_event_stream_ends'),
    liveItems: qualifiedTable(schema, 'pier_event_live_items'),
    liveVersions: qualifiedTable(schema, 'pier_event_live_versions'),
    catalogChangeLog: qualifiedTable(schema, 'pier_event_catalog_change_log'),
    sourceHealth: qualifiedTable(schema, 'pier_event_source_health'),
  };
}

export const POSTGRES_EVENT_MIGRATION_V2: PostgresMigration = {
  version: 2,
  name: '002_phase2_events',
  statements(schema) {
    const t = postgresEventTables(schema);
    return [
      `CREATE TABLE IF NOT EXISTS ${t.sources} (
        agent TEXT PRIMARY KEY
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.observed} (
        id TEXT PRIMARY KEY,
        cwd TEXT NOT NULL,
        agent TEXT NOT NULL,
        summary TEXT NOT NULL,
        state TEXT NOT NULL,
        seen BOOLEAN NOT NULL DEFAULT FALSE,
        pending BOOLEAN NOT NULL DEFAULT FALSE,
        fresh BOOLEAN NOT NULL DEFAULT FALSE
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.capabilities} (
        session TEXT PRIMARY KEY,
        digest TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.marks} (
        session TEXT NOT NULL,
        id TEXT NOT NULL,
        digest TEXT NOT NULL,
        status TEXT,
        turn_id TEXT,
        PRIMARY KEY (session, id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.historyCheckpoints} (
        session TEXT PRIMARY KEY,
        turns TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.historyWork} (
        session TEXT NOT NULL,
        turn_id TEXT NOT NULL,
        revision INTEGER NOT NULL,
        PRIMARY KEY (session, turn_id)
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.events} (
        id BIGSERIAL PRIMARY KEY,
        session TEXT NOT NULL,
        agent TEXT NOT NULL,
        cwd TEXT NOT NULL,
        at TEXT NOT NULL,
        payload JSONB NOT NULL
      )`,
      `CREATE UNIQUE INDEX IF NOT EXISTS pier_events_native_lifecycle_unique
        ON ${t.events} (
          session,
          (payload->>'type'),
          (payload->>'turnId'),
          COALESCE(payload->>'itemId', '')
        )
        WHERE payload->>'source' = 'native'
          AND payload->>'type' IN (
            'turn.started',
            'turn.completed',
            'turn.failed',
            'turn.interrupted',
            'item.started',
            'item.completed'
          )`,
      `CREATE INDEX IF NOT EXISTS pier_events_session_id ON ${t.events} (session, id)`,
      `CREATE TABLE IF NOT EXISTS ${t.nativeQueue} (
        seq BIGSERIAL UNIQUE NOT NULL,
        key TEXT PRIMARY KEY,
        session TEXT NOT NULL,
        at TEXT NOT NULL,
        payload TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.settings} (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.localCatalog} (
        id TEXT PRIMARY KEY,
        payload JSONB NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.remoteCursors} (
        device TEXT NOT NULL,
        epoch TEXT NOT NULL,
        cursor BIGINT NOT NULL,
        PRIMARY KEY (device, epoch)
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.liveMessages} (
        seq BIGSERIAL UNIQUE NOT NULL,
        session TEXT NOT NULL,
        request TEXT NOT NULL,
        message TEXT NOT NULL,
        source TEXT,
        text TEXT NOT NULL,
        at TEXT NOT NULL,
        interrupted BOOLEAN NOT NULL DEFAULT FALSE,
        PRIMARY KEY (session, request, message)
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.liveItems} (
        seq BIGSERIAL UNIQUE NOT NULL,
        session TEXT NOT NULL,
        turn TEXT NOT NULL,
        item TEXT NOT NULL,
        observer TEXT NOT NULL,
        from_start BOOLEAN NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL,
        phase TEXT,
        PRIMARY KEY (session, turn, item)
      )`,
      `CREATE TABLE IF NOT EXISTS ${t.liveVersions} (
        session TEXT PRIMARY KEY,
        sequence INTEGER NOT NULL
      )`,
    ];
  },
};

export const POSTGRES_EVENT_MIGRATION_V6: PostgresMigration = {
  version: 6,
  name: '006_event_wait_signature',
  statements(schema) {
    const t = postgresEventTables(schema);
    return [
      // Stable signature of activity.waiting, mirroring the SQLite observed column.
      `ALTER TABLE ${t.observed} ADD COLUMN IF NOT EXISTS wait_signature TEXT`,
    ];
  },
};

export const POSTGRES_EVENT_MIGRATION_V8: PostgresMigration = {
  version: 8,
  name: '008_event_marks_resync',
  statements(schema) {
    const t = postgresEventTables(schema);
    return [
      // Set by the marks retention sweep when it drops a session's baseline; the
      // next detail emits one coarse transcript.changed instead of a replay.
      `ALTER TABLE ${t.observed} ADD COLUMN IF NOT EXISTS marks_resync INTEGER NOT NULL DEFAULT 0`,
    ];
  },
};

export const POSTGRES_EVENT_MIGRATION_V9: PostgresMigration = {
  version: 9,
  name: '009_event_live_input',
  statements(schema) {
    const t = postgresEventTables(schema);
    return [`ALTER TABLE ${t.liveItems} ADD COLUMN IF NOT EXISTS input_id TEXT`];
  },
};

export const POSTGRES_EVENT_MIGRATION_V10: PostgresMigration = {
  version: 10,
  name: '010_stream_ends',
  statements(schema) {
    const t = postgresEventTables(schema);
    return [
      `CREATE TABLE IF NOT EXISTS ${t.streamEnds} (
        session TEXT NOT NULL,
        request TEXT NOT NULL,
        slot TEXT NOT NULL,
        outcome TEXT NOT NULL CHECK (outcome IN ('failed','completed','interrupted')),
        PRIMARY KEY (session,request,slot)
      )`,
    ];
  },
};

export function postgresCatalogChangeLogStatements(rawSchema?: string): readonly string[] {
  const t = postgresEventTables(rawSchema);
  return [
    `CREATE TABLE IF NOT EXISTS ${t.catalogChangeLog} (
      revision BIGINT NOT NULL,
      seq INTEGER NOT NULL,
      op TEXT NOT NULL CHECK (op IN ('upsert','remove','source.status')),
      session_id TEXT NOT NULL,
      cwd TEXT NOT NULL DEFAULT '',
      payload JSONB,
      byte_size INTEGER NOT NULL DEFAULT 0,
      recorded_at BIGINT NOT NULL,
      PRIMARY KEY (revision, seq)
    )`,
    `CREATE INDEX IF NOT EXISTS pier_event_catalog_change_log_recorded_at
      ON ${t.catalogChangeLog} (recorded_at)`,
    `INSERT INTO ${t.settings} (key, value)
      SELECT 'catalog_log_floor',
             COALESCE(
               (SELECT value FROM ${t.settings} WHERE key = 'directory_revision' AND CAST(value AS BIGINT) > 0),
               '0'
             )
      ON CONFLICT (key) DO NOTHING`,
  ];
}

export const POSTGRES_EVENT_MIGRATION_V22: PostgresMigration = {
  version: 22,
  name: '022_catalog_change_log',
  statements(schema) {
    return postgresCatalogChangeLogStatements(schema);
  },
};

export const POSTGRES_EVENT_MIGRATIONS: readonly PostgresMigration[] = [
  POSTGRES_EVENT_MIGRATION_V2,
  POSTGRES_EVENT_MIGRATION_V6,
  POSTGRES_EVENT_MIGRATION_V8,
  POSTGRES_EVENT_MIGRATION_V9,
  POSTGRES_EVENT_MIGRATION_V10,
  POSTGRES_EVENT_MIGRATION_V22,
];
