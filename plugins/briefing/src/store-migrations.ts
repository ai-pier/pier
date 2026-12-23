export const SQLITE_MIGRATION_SQL = `
  CREATE TABLE IF NOT EXISTS briefing_configs (
    owner_id TEXT PRIMARY KEY,
    coordinator_session_id TEXT,
    deterministic_only INTEGER NOT NULL DEFAULT 0,
    debounce_seconds INTEGER NOT NULL DEFAULT 300,
    morning_enabled INTEGER NOT NULL DEFAULT 0,
    morning_time TEXT NOT NULL DEFAULT '09:30',
    evening_enabled INTEGER NOT NULL DEFAULT 0,
    evening_time TEXT NOT NULL DEFAULT '21:30',
    custom_cron TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    notify_digest_enabled INTEGER NOT NULL DEFAULT 0,
    default_prompt TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS briefing_digests (
    owner_id TEXT PRIMARY KEY,
    status TEXT NOT NULL DEFAULT 'idle',
    last_run_at TEXT,
    last_success_at TEXT,
    last_trigger TEXT,
    last_error TEXT,
    last_error_code TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    pending_buffer_count INTEGER NOT NULL DEFAULT 0,
    next_scheduled_at TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS briefing_items (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    dedupe_key TEXT NOT NULL,
    session_id TEXT NOT NULL,
    session_title TEXT NOT NULL,
    group_id TEXT,
    group_title TEXT,
    source TEXT NOT NULL,
    priority TEXT NOT NULL,
    reason TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    suggested_options_json TEXT,
    recommended_action TEXT,
    status TEXT NOT NULL DEFAULT 'open',
    snoozed_until TEXT,
    resolved_at TEXT,
    resolved_by TEXT,
    last_request_id TEXT,
    metadata_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(owner_id, dedupe_key)
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_status
    ON briefing_items (owner_id, status, priority, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_session
    ON briefing_items (owner_id, session_id, status);

  CREATE TABLE IF NOT EXISTS briefing_watermarks (
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_processed_turn_id TEXT NOT NULL,
    last_event_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, session_id)
  );

  CREATE TABLE IF NOT EXISTS briefing_buffer (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    session_title TEXT NOT NULL,
    group_id TEXT,
    group_title TEXT,
    turn_id TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    event_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(owner_id, session_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_buffer_unconsumed
    ON briefing_buffer (owner_id, consumed_at, created_at ASC);

  CREATE TABLE IF NOT EXISTS briefing_memories (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(owner_id, key)
  );

  CREATE TABLE IF NOT EXISTS briefing_audits (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    session_id TEXT,
    session_title TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL,
    request_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_audits_owner_created
    ON briefing_audits (owner_id, created_at DESC);
`;

export interface PostgresBriefingTables {
  configs: string;
  digests: string;
  items: string;
  watermarks: string;
  buffer: string;
  memories: string;
  audits: string;
}

export function buildPostgresInitialStatements(t: PostgresBriefingTables): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${t.configs} (
      owner_id TEXT PRIMARY KEY,
      coordinator_session_id TEXT,
      deterministic_only BOOLEAN NOT NULL DEFAULT FALSE,
      debounce_seconds INTEGER NOT NULL DEFAULT 300,
      morning_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      morning_time TEXT NOT NULL DEFAULT '09:30',
      evening_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      evening_time TEXT NOT NULL DEFAULT '21:30',
      custom_cron TEXT,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      default_prompt TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.digests} (
      owner_id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'idle',
      last_run_at TEXT,
      last_success_at TEXT,
      last_trigger TEXT,
      last_error TEXT,
      last_error_code TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      pending_buffer_count INTEGER NOT NULL DEFAULT 0,
      next_scheduled_at TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.items} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      dedupe_key TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_title TEXT NOT NULL,
      group_id TEXT,
      group_title TEXT,
      source TEXT NOT NULL,
      priority TEXT NOT NULL,
      reason TEXT NOT NULL,
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      suggested_options_json TEXT,
      recommended_action TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      snoozed_until TEXT,
      resolved_at TEXT,
      resolved_by TEXT,
      last_request_id TEXT,
      metadata_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_id, dedupe_key)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_status
      ON ${t.items} (owner_id, status, priority, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_session
      ON ${t.items} (owner_id, session_id, status)`,
    `CREATE TABLE IF NOT EXISTS ${t.watermarks} (
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      last_processed_turn_id TEXT NOT NULL,
      last_event_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (owner_id, session_id)
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.buffer} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      session_title TEXT NOT NULL,
      group_id TEXT,
      group_title TEXT,
      turn_id TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      event_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (owner_id, session_id, turn_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_buffer_unconsumed
      ON ${t.buffer} (owner_id, consumed_at, created_at ASC)`,
    `CREATE TABLE IF NOT EXISTS ${t.memories} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_id, key)
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.audits} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      session_id TEXT,
      session_title TEXT,
      action TEXT NOT NULL,
      summary TEXT NOT NULL,
      request_id TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_audits_owner_created
      ON ${t.audits} (owner_id, created_at DESC)`,
  ];
}
