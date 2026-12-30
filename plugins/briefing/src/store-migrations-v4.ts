import type { PostgresBriefingTables } from './store-migrations.ts';

export const SQLITE_MIGRATE_V3_TO_V4_STATEMENTS: readonly string[] = [
  `ALTER TABLE briefing_coordinators ADD COLUMN max_wait_seconds INTEGER NOT NULL DEFAULT 30`,
  `ALTER TABLE briefing_coordinators ADD COLUMN max_batch_size INTEGER NOT NULL DEFAULT 10`,
  `ALTER TABLE briefing_coordinators ADD COLUMN allow_auto_reply INTEGER NOT NULL DEFAULT 0`,
  `ALTER TABLE briefing_items ADD COLUMN turn_id TEXT`,
  `ALTER TABLE briefing_items ADD COLUMN raw_text TEXT`,
  `ALTER TABLE briefing_items ADD COLUMN bucket TEXT NOT NULL DEFAULT 'action_needed'`,
  `ALTER TABLE briefing_items ADD COLUMN triage_status TEXT NOT NULL DEFAULT 'triaged'`,
  `ALTER TABLE briefing_items ADD COLUMN triage_reason TEXT`,
  `ALTER TABLE briefing_items ADD COLUMN matched_rule_id TEXT`,
  `ALTER TABLE briefing_items ADD COLUMN triage_error TEXT`,
  `UPDATE briefing_items
      SET bucket = CASE
        WHEN priority = 'review' THEN 'review'
        WHEN priority = 'digest' THEN 'filtered'
        ELSE 'action_needed'
      END`,
  `UPDATE briefing_items
      SET status = 'dismissed',
          resolved_by = 'migrated_v2_cleanup',
          resolved_at = COALESCE(resolved_at, updated_at)
    WHERE source = 'deterministic' AND status IN ('open', 'snoozed')`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_bucket_status
    ON briefing_items (owner_id, coordinator_id, bucket, status, updated_at DESC)`,
  `CREATE TABLE IF NOT EXISTS briefing_inbox_rules (
    id TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 100,
    source_mode TEXT NOT NULL DEFAULT 'leads',
    config_json TEXT NOT NULL DEFAULT '{}',
    action TEXT NOT NULL DEFAULT 'triage',
    coordinator_id TEXT NOT NULL DEFAULT 'global',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_inbox_rules_owner_priority
    ON briefing_inbox_rules (owner_id, priority ASC, created_at ASC)`,
  `CREATE TABLE IF NOT EXISTS briefing_triage_queue (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
    item_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    turn_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    available_at TEXT NOT NULL,
    enqueued_at TEXT NOT NULL,
    batch_id TEXT,
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    updated_at TEXT NOT NULL,
    UNIQUE(owner_id, coordinator_id, item_id)
  )`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_fifo
    ON briefing_triage_queue (owner_id, coordinator_id, status, enqueued_at ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_briefing_triage_queue_session
    ON briefing_triage_queue (owner_id, session_id, status)`,
];

export interface PostgresBriefingV4Tables extends PostgresBriefingTables {
  inboxRules: string;
  triageQueue: string;
  sessionWatermarks: string;
}

export function buildPostgresV3ToV4MigrationStatements(t: PostgresBriefingV4Tables): string[] {
  return [
    `ALTER TABLE ${t.coordinators} ADD COLUMN IF NOT EXISTS max_wait_seconds INTEGER NOT NULL DEFAULT 30`,
    `ALTER TABLE ${t.coordinators} ADD COLUMN IF NOT EXISTS max_batch_size INTEGER NOT NULL DEFAULT 10`,
    `ALTER TABLE ${t.coordinators} ADD COLUMN IF NOT EXISTS allow_auto_reply BOOLEAN NOT NULL DEFAULT FALSE`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS turn_id TEXT`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS raw_text TEXT`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS bucket TEXT NOT NULL DEFAULT 'action_needed'`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS triage_status TEXT NOT NULL DEFAULT 'triaged'`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS triage_reason TEXT`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS matched_rule_id TEXT`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS triage_error TEXT`,
    `UPDATE ${t.items}
        SET bucket = CASE
          WHEN priority = 'review' THEN 'review'
          WHEN priority = 'digest' THEN 'filtered'
          ELSE 'action_needed'
        END`,
    `UPDATE ${t.items}
        SET status = 'dismissed',
            resolved_by = 'migrated_v2_cleanup',
            resolved_at = COALESCE(resolved_at, updated_at)
      WHERE source = 'deterministic' AND status IN ('open', 'snoozed')`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_bucket_status
      ON ${t.items} (owner_id, coordinator_id, bucket, status, updated_at DESC)`,
    `CREATE TABLE IF NOT EXISTS ${t.inboxRules} (
      id TEXT NOT NULL,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      priority INTEGER NOT NULL DEFAULT 100,
      source_mode TEXT NOT NULL DEFAULT 'leads',
      config_json TEXT NOT NULL DEFAULT '{}',
      action TEXT NOT NULL DEFAULT 'triage',
      coordinator_id TEXT NOT NULL DEFAULT 'global',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_inbox_rules_owner_priority
      ON ${t.inboxRules} (owner_id, priority ASC, created_at ASC)`,
    `CREATE TABLE IF NOT EXISTS ${t.triageQueue} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
      item_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      turn_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      available_at TEXT NOT NULL,
      enqueued_at TEXT NOT NULL,
      batch_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      last_error TEXT,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_id, coordinator_id, item_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_triage_queue_fifo
      ON ${t.triageQueue} (owner_id, coordinator_id, status, enqueued_at ASC)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_triage_queue_session
      ON ${t.triageQueue} (owner_id, session_id, status)`,
  ];
}
