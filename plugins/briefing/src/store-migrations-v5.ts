import type { PostgresBriefingV4Tables } from './store-migrations-v4.ts';

export const SQLITE_MIGRATE_V4_TO_V5_STATEMENTS: readonly string[] = [
  `ALTER TABLE briefing_triage_queue ADD COLUMN seq INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE briefing_triage_queue ADD COLUMN dispatch_request_id TEXT`,
  `UPDATE briefing_triage_queue
      SET seq = rowid
    WHERE seq = 0`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_fifo_v5
    ON briefing_triage_queue (owner_id, coordinator_id, status, available_at ASC, enqueued_at ASC, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_batch
    ON briefing_triage_queue (owner_id, batch_id)`,
  `UPDATE briefing_buffer
      SET consumed_at = COALESCE(consumed_at, created_at)
    WHERE consumed_at IS NULL`,
];

export function buildPostgresV4ToV5MigrationStatements(t: PostgresBriefingV4Tables): string[] {
  return [
    `ALTER TABLE ${t.triageQueue} ADD COLUMN IF NOT EXISTS seq BIGSERIAL`,
    `ALTER TABLE ${t.triageQueue} ADD COLUMN IF NOT EXISTS dispatch_request_id TEXT`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_triage_queue_fifo_v5
      ON ${t.triageQueue} (owner_id, coordinator_id, status, available_at ASC, enqueued_at ASC, seq ASC)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_triage_queue_batch
      ON ${t.triageQueue} (owner_id, batch_id)`,
    `UPDATE ${t.buffer}
        SET consumed_at = COALESCE(consumed_at, created_at)
      WHERE consumed_at IS NULL`,
  ];
}

export const SQLITE_MIGRATE_V5_TO_V6_STATEMENTS: readonly string[] = [
  `ALTER TABLE briefing_items ADD COLUMN active_since TEXT`,
  `ALTER TABLE briefing_items ADD COLUMN event_cursor INTEGER`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_status_session
    ON briefing_items (owner_id, status, session_id)`,
];

export function buildPostgresV5ToV6MigrationStatements(t: PostgresBriefingV4Tables): string[] {
  return [
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS active_since TEXT`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS event_cursor BIGINT`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_status_session
      ON ${t.items} (owner_id, status, session_id)`,
  ];
}

export const SQLITE_MIGRATE_V6_TO_V7_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS briefing_session_watermarks (
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_cursor INTEGER,
    last_event_at TEXT,
    last_turn_id TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, session_id)
  )`,
];

export function buildPostgresV6ToV7MigrationStatements(t: PostgresBriefingV4Tables): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${t.sessionWatermarks} (
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_cursor BIGINT,
      last_event_at TEXT,
      last_turn_id TEXT,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, session_id)
    )`,
  ];
}

export const SQLITE_MIGRATE_V7_TO_V8_STATEMENTS: readonly string[] = [
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_seq
    ON briefing_triage_queue (seq)`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_cleanup
    ON briefing_triage_queue (status, updated_at)`,
];

export function buildPostgresV7ToV8MigrationStatements(t: PostgresBriefingV4Tables): string[] {
  return [
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_triage_queue_cleanup
      ON ${t.triageQueue} (status, updated_at)`,
  ];
}
