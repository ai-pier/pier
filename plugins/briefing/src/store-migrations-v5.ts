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
