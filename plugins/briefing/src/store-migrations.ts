export const SQLITE_V2_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS briefing_owner_prefs (
    owner_id TEXT PRIMARY KEY,
    hint_dismissed_at TEXT,
    default_coordinator_id TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS briefing_coordinators (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}',
    coordinator_session_id TEXT,
    deterministic_only INTEGER NOT NULL DEFAULT 0,
    default_prompt TEXT NOT NULL,
    debounce_seconds INTEGER NOT NULL DEFAULT 300,
    morning_enabled INTEGER NOT NULL DEFAULT 0,
    morning_time TEXT NOT NULL DEFAULT '09:30',
    evening_enabled INTEGER NOT NULL DEFAULT 0,
    evening_time TEXT NOT NULL DEFAULT '21:30',
    custom_cron TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    notify_digest_enabled INTEGER NOT NULL DEFAULT 0,
    last_digest_at TEXT,
    last_digest_status TEXT NOT NULL DEFAULT 'idle',
    last_digest_error TEXT,
    last_digest_error_code TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_coordinators_owner
    ON briefing_coordinators (owner_id, created_at ASC);
  CREATE INDEX IF NOT EXISTS idx_briefing_coordinators_session
    ON briefing_coordinators (coordinator_session_id);

  CREATE TABLE IF NOT EXISTS briefing_digests (
    coordinator_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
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
  CREATE INDEX IF NOT EXISTS idx_briefing_digests_owner
    ON briefing_digests (owner_id);

  CREATE TABLE IF NOT EXISTS briefing_items (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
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
    UNIQUE(owner_id, coordinator_id, dedupe_key)
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_coord_status
    ON briefing_items (owner_id, coordinator_id, status, priority, updated_at DESC);
  CREATE INDEX IF NOT EXISTS idx_briefing_items_owner_session
    ON briefing_items (owner_id, session_id, status);

  CREATE TABLE IF NOT EXISTS briefing_watermarks (
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL,
    last_processed_turn_id TEXT NOT NULL,
    last_event_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (coordinator_id, session_id)
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_watermarks_owner
    ON briefing_watermarks (owner_id, coordinator_id);

  CREATE TABLE IF NOT EXISTS briefing_buffer (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
    session_id TEXT NOT NULL,
    session_title TEXT NOT NULL,
    group_id TEXT,
    group_title TEXT,
    turn_id TEXT NOT NULL,
    excerpt TEXT NOT NULL,
    event_at TEXT NOT NULL,
    consumed_at TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(coordinator_id, session_id, turn_id)
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_buffer_unconsumed
    ON briefing_buffer (owner_id, coordinator_id, consumed_at, created_at ASC);

  CREATE TABLE IF NOT EXISTS briefing_memories (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
    key TEXT NOT NULL,
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    updated_by TEXT NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    UNIQUE(owner_id, coordinator_id, key)
  );

  CREATE TABLE IF NOT EXISTS briefing_audits (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    coordinator_id TEXT NOT NULL DEFAULT '',
    session_id TEXT,
    session_title TEXT,
    action TEXT NOT NULL,
    summary TEXT NOT NULL,
    request_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS idx_briefing_audits_owner_coord_created
    ON briefing_audits (owner_id, coordinator_id, created_at DESC);
`;

export const SQLITE_MIGRATE_V1_TO_V2_SQL = `
  BEGIN;

  CREATE TABLE IF NOT EXISTS briefing_owner_prefs (
    owner_id TEXT PRIMARY KEY,
    hint_dismissed_at TEXT,
    default_coordinator_id TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS briefing_coordinators (
    id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,
    scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}',
    coordinator_session_id TEXT,
    deterministic_only INTEGER NOT NULL DEFAULT 0,
    default_prompt TEXT NOT NULL,
    debounce_seconds INTEGER NOT NULL DEFAULT 300,
    morning_enabled INTEGER NOT NULL DEFAULT 0,
    morning_time TEXT NOT NULL DEFAULT '09:30',
    evening_enabled INTEGER NOT NULL DEFAULT 0,
    evening_time TEXT NOT NULL DEFAULT '21:30',
    custom_cron TEXT,
    timezone TEXT NOT NULL DEFAULT 'UTC',
    notify_digest_enabled INTEGER NOT NULL DEFAULT 0,
    last_digest_at TEXT,
    last_digest_status TEXT NOT NULL DEFAULT 'idle',
    last_digest_error TEXT,
    last_digest_error_code TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  INSERT OR IGNORE INTO briefing_coordinators (
    id, owner_id, name, enabled, scope_json, coordinator_session_id,
    deterministic_only, default_prompt, debounce_seconds,
    morning_enabled, morning_time, evening_enabled, evening_time,
    custom_cron, timezone, notify_digest_enabled,
    last_digest_at, last_digest_status, last_digest_error, last_digest_error_code,
    consecutive_failures, created_at, updated_at
  )
  SELECT
    'legacy-' || c.owner_id,
    c.owner_id,
    '全局总控',
    1,
    '{"kind":"all"}',
    c.coordinator_session_id,
    c.deterministic_only,
    c.default_prompt,
    c.debounce_seconds,
    c.morning_enabled,
    c.morning_time,
    c.evening_enabled,
    c.evening_time,
    c.custom_cron,
    c.timezone,
    c.notify_digest_enabled,
    d.last_run_at,
    COALESCE(d.status, 'idle'),
    d.last_error,
    d.last_error_code,
    COALESCE(d.consecutive_failures, 0),
    c.updated_at,
    c.updated_at
  FROM briefing_configs c
  LEFT JOIN briefing_digests d ON d.owner_id = c.owner_id;

  INSERT OR IGNORE INTO briefing_owner_prefs (owner_id, hint_dismissed_at, default_coordinator_id, updated_at)
  SELECT owner_id, NULL, 'legacy-' || owner_id, updated_at FROM briefing_configs;

  DROP INDEX IF EXISTS idx_briefing_items_owner_status;
  DROP INDEX IF EXISTS idx_briefing_items_owner_session;
  DROP INDEX IF EXISTS idx_briefing_buffer_unconsumed;
  DROP INDEX IF EXISTS idx_briefing_audits_owner_created;

  ALTER TABLE briefing_digests RENAME TO briefing_digests_v1;
  ALTER TABLE briefing_items RENAME TO briefing_items_v1;
  ALTER TABLE briefing_watermarks RENAME TO briefing_watermarks_v1;
  ALTER TABLE briefing_buffer RENAME TO briefing_buffer_v1;
  ALTER TABLE briefing_memories RENAME TO briefing_memories_v1;
  ALTER TABLE briefing_audits RENAME TO briefing_audits_v1;

  ${SQLITE_V2_SCHEMA_SQL}

  INSERT OR IGNORE INTO briefing_digests (
    coordinator_id, owner_id, status, last_run_at, last_success_at, last_trigger,
    last_error, last_error_code, consecutive_failures, pending_buffer_count,
    next_scheduled_at, updated_at
  )
  SELECT
    COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = d.owner_id), 'legacy-' || d.owner_id),
    d.owner_id, d.status, d.last_run_at, d.last_success_at, d.last_trigger,
    d.last_error, d.last_error_code, d.consecutive_failures, d.pending_buffer_count,
    d.next_scheduled_at, d.updated_at
  FROM briefing_digests_v1 d;

  INSERT OR IGNORE INTO briefing_items (
    id, owner_id, coordinator_id, dedupe_key, session_id, session_title,
    group_id, group_title, source, priority, reason, title, summary,
    suggested_options_json, recommended_action, status, snoozed_until,
    resolved_at, resolved_by, last_request_id, metadata_json, created_at, updated_at
  )
  SELECT
    i.id, i.owner_id,
    CASE WHEN i.source = 'deterministic' THEN ''
         ELSE COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = i.owner_id), '') END,
    i.dedupe_key, i.session_id, i.session_title,
    i.group_id, i.group_title, i.source, i.priority, i.reason, i.title, i.summary,
    i.suggested_options_json, i.recommended_action, i.status, i.snoozed_until,
    i.resolved_at, i.resolved_by, i.last_request_id, i.metadata_json, i.created_at, i.updated_at
  FROM briefing_items_v1 i;

  INSERT OR IGNORE INTO briefing_watermarks (
    owner_id, coordinator_id, session_id, last_processed_turn_id, last_event_at, updated_at
  )
  SELECT
    w.owner_id,
    COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = w.owner_id), ''),
    w.session_id, w.last_processed_turn_id, w.last_event_at, w.updated_at
  FROM briefing_watermarks_v1 w;

  INSERT OR IGNORE INTO briefing_buffer (
    id, owner_id, coordinator_id, session_id, session_title, group_id, group_title,
    turn_id, excerpt, event_at, consumed_at, created_at
  )
  SELECT
    b.id, b.owner_id,
    COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = b.owner_id), ''),
    b.session_id, b.session_title, b.group_id, b.group_title,
    b.turn_id, b.excerpt, b.event_at, b.consumed_at, b.created_at
  FROM briefing_buffer_v1 b;

  INSERT OR IGNORE INTO briefing_memories (
    id, owner_id, coordinator_id, key, title, content, updated_by, created_at, updated_at
  )
  SELECT
    m.id, m.owner_id,
    COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = m.owner_id), ''),
    m.key, m.title, m.content, m.updated_by, m.created_at, m.updated_at
  FROM briefing_memories_v1 m;

  INSERT OR IGNORE INTO briefing_audits (
    id, owner_id, coordinator_id, session_id, session_title, action, summary, request_id, created_at
  )
  SELECT
    a.id, a.owner_id,
    COALESCE((SELECT default_coordinator_id FROM briefing_owner_prefs p WHERE p.owner_id = a.owner_id), ''),
    a.session_id, a.session_title, a.action, a.summary, a.request_id, a.created_at
  FROM briefing_audits_v1 a;

  DROP TABLE briefing_digests_v1;
  DROP TABLE briefing_items_v1;
  DROP TABLE briefing_watermarks_v1;
  DROP TABLE briefing_buffer_v1;
  DROP TABLE briefing_memories_v1;
  DROP TABLE briefing_audits_v1;
  DROP TABLE briefing_configs;

  COMMIT;
`;

export const SQLITE_MIGRATE_V2_TO_V3_SQL = `
  ALTER TABLE briefing_owner_prefs ADD COLUMN overview_enabled INTEGER NOT NULL DEFAULT 0;
  INSERT INTO briefing_owner_prefs (owner_id, overview_enabled, updated_at)
  SELECT owner_id, 1, MAX(updated_at)
  FROM briefing_coordinators
  GROUP BY owner_id
  ON CONFLICT(owner_id) DO UPDATE SET overview_enabled = 1;
`;

export interface PostgresBriefingTables {
  configs: string;
  ownerPrefs: string;
  coordinators: string;
  digests: string;
  items: string;
  watermarks: string;
  buffer: string;
  memories: string;
  audits: string;
}

export function buildPostgresV2Statements(t: PostgresBriefingTables): string[] {
  return [
    `CREATE TABLE IF NOT EXISTS ${t.ownerPrefs} (
      owner_id TEXT PRIMARY KEY,
      hint_dismissed_at TEXT,
      default_coordinator_id TEXT,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.coordinators} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      name TEXT NOT NULL,
      enabled BOOLEAN NOT NULL DEFAULT TRUE,
      scope_json TEXT NOT NULL DEFAULT '{"kind":"all"}',
      coordinator_session_id TEXT,
      deterministic_only BOOLEAN NOT NULL DEFAULT FALSE,
      default_prompt TEXT NOT NULL,
      debounce_seconds INTEGER NOT NULL DEFAULT 300,
      morning_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      morning_time TEXT NOT NULL DEFAULT '09:30',
      evening_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      evening_time TEXT NOT NULL DEFAULT '21:30',
      custom_cron TEXT,
      timezone TEXT NOT NULL DEFAULT 'UTC',
      notify_digest_enabled BOOLEAN NOT NULL DEFAULT FALSE,
      last_digest_at TEXT,
      last_digest_status TEXT NOT NULL DEFAULT 'idle',
      last_digest_error TEXT,
      last_digest_error_code TEXT,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_coordinators_owner
      ON ${t.coordinators} (owner_id, created_at ASC)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_coordinators_session
      ON ${t.coordinators} (coordinator_session_id)`,
    `CREATE TABLE IF NOT EXISTS ${t.digests} (
      coordinator_id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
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
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_digests_owner
      ON ${t.digests} (owner_id)`,
    `CREATE TABLE IF NOT EXISTS ${t.items} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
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
      UNIQUE (owner_id, coordinator_id, dedupe_key)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_coord_status
      ON ${t.items} (owner_id, coordinator_id, status, priority, updated_at DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_session
      ON ${t.items} (owner_id, session_id, status)`,
    `CREATE TABLE IF NOT EXISTS ${t.watermarks} (
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL,
      last_processed_turn_id TEXT NOT NULL,
      last_event_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (coordinator_id, session_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_watermarks_owner
      ON ${t.watermarks} (owner_id, coordinator_id)`,
    `CREATE TABLE IF NOT EXISTS ${t.buffer} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
      session_id TEXT NOT NULL,
      session_title TEXT NOT NULL,
      group_id TEXT,
      group_title TEXT,
      turn_id TEXT NOT NULL,
      excerpt TEXT NOT NULL,
      event_at TEXT NOT NULL,
      consumed_at TEXT,
      created_at TEXT NOT NULL,
      UNIQUE (coordinator_id, session_id, turn_id)
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_buffer_unconsumed
      ON ${t.buffer} (owner_id, coordinator_id, consumed_at, created_at ASC)`,
    `CREATE TABLE IF NOT EXISTS ${t.memories} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
      key TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      updated_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (owner_id, coordinator_id, key)
    )`,
    `CREATE TABLE IF NOT EXISTS ${t.audits} (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      coordinator_id TEXT NOT NULL DEFAULT '',
      session_id TEXT,
      session_title TEXT,
      action TEXT NOT NULL,
      summary TEXT NOT NULL,
      request_id TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_audits_owner_coord_created
      ON ${t.audits} (owner_id, coordinator_id, created_at DESC)`,
  ];
}

export function buildPostgresV1ToV2MigrationStatements(t: PostgresBriefingTables): string[] {
  return [
    ...buildPostgresV2Statements(t).slice(0, 4),
    `INSERT INTO ${t.coordinators} (
      id, owner_id, name, enabled, scope_json, coordinator_session_id,
      deterministic_only, default_prompt, debounce_seconds,
      morning_enabled, morning_time, evening_enabled, evening_time,
      custom_cron, timezone, notify_digest_enabled,
      last_digest_at, last_digest_status, last_digest_error, last_digest_error_code,
      consecutive_failures, created_at, updated_at
    )
    SELECT
      'legacy-' || c.owner_id,
      c.owner_id,
      '全局总控',
      TRUE,
      '{"kind":"all"}',
      c.coordinator_session_id,
      c.deterministic_only,
      c.default_prompt,
      c.debounce_seconds,
      c.morning_enabled,
      c.morning_time,
      c.evening_enabled,
      c.evening_time,
      c.custom_cron,
      c.timezone,
      c.notify_digest_enabled,
      d.last_run_at,
      COALESCE(d.status, 'idle'),
      d.last_error,
      d.last_error_code,
      COALESCE(d.consecutive_failures, 0),
      c.updated_at,
      c.updated_at
    FROM ${t.configs} c
    LEFT JOIN ${t.digests} d ON d.owner_id = c.owner_id
    ON CONFLICT (id) DO NOTHING`,
    `INSERT INTO ${t.ownerPrefs} (owner_id, hint_dismissed_at, default_coordinator_id, updated_at)
     SELECT owner_id, NULL, 'legacy-' || owner_id, updated_at FROM ${t.configs}
     ON CONFLICT (owner_id) DO NOTHING`,
    `ALTER TABLE ${t.digests} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.digests} d SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = d.owner_id), 'legacy-' || d.owner_id) WHERE d.coordinator_id = ''`,
    `ALTER TABLE ${t.digests} DROP CONSTRAINT IF EXISTS pier_briefing_digests_pkey`,
    `ALTER TABLE ${t.digests} ADD PRIMARY KEY (coordinator_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_digests_owner ON ${t.digests} (owner_id)`,
    `ALTER TABLE ${t.items} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.items} i SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = i.owner_id), '') WHERE i.source != 'deterministic' AND i.coordinator_id = ''`,
    `ALTER TABLE ${t.items} DROP CONSTRAINT IF EXISTS pier_briefing_items_owner_id_dedupe_key_key`,
    `ALTER TABLE ${t.items} ADD CONSTRAINT pier_briefing_items_owner_coord_dedupe_key UNIQUE (owner_id, coordinator_id, dedupe_key)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_items_owner_coord_status ON ${t.items} (owner_id, coordinator_id, status, priority, updated_at DESC)`,
    `ALTER TABLE ${t.watermarks} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.watermarks} w SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = w.owner_id), '') WHERE w.coordinator_id = ''`,
    `ALTER TABLE ${t.watermarks} DROP CONSTRAINT IF EXISTS pier_briefing_watermarks_pkey`,
    `ALTER TABLE ${t.watermarks} ADD PRIMARY KEY (coordinator_id, session_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_watermarks_owner ON ${t.watermarks} (owner_id, coordinator_id)`,
    `ALTER TABLE ${t.buffer} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.buffer} b SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = b.owner_id), '') WHERE b.coordinator_id = ''`,
    `ALTER TABLE ${t.buffer} DROP CONSTRAINT IF EXISTS pier_briefing_buffer_owner_id_session_id_turn_id_key`,
    `ALTER TABLE ${t.buffer} ADD CONSTRAINT pier_briefing_buffer_coord_session_turn_key UNIQUE (coordinator_id, session_id, turn_id)`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_buffer_unconsumed_v2 ON ${t.buffer} (owner_id, coordinator_id, consumed_at, created_at ASC)`,
    `ALTER TABLE ${t.memories} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.memories} m SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = m.owner_id), '') WHERE m.coordinator_id = ''`,
    `ALTER TABLE ${t.memories} DROP CONSTRAINT IF EXISTS pier_briefing_memories_owner_id_key_key`,
    `ALTER TABLE ${t.memories} ADD CONSTRAINT pier_briefing_memories_owner_coord_key UNIQUE (owner_id, coordinator_id, key)`,
    `ALTER TABLE ${t.audits} ADD COLUMN IF NOT EXISTS coordinator_id TEXT NOT NULL DEFAULT ''`,
    `UPDATE ${t.audits} a SET coordinator_id = COALESCE((SELECT default_coordinator_id FROM ${t.ownerPrefs} p WHERE p.owner_id = a.owner_id), '') WHERE a.coordinator_id = ''`,
    `CREATE INDEX IF NOT EXISTS idx_pier_briefing_audits_owner_coord_created ON ${t.audits} (owner_id, coordinator_id, created_at DESC)`,
  ];
}

export function buildPostgresV2ToV3MigrationStatements(t: PostgresBriefingTables): string[] {
  return [
    `ALTER TABLE ${t.ownerPrefs} ADD COLUMN IF NOT EXISTS overview_enabled BOOLEAN NOT NULL DEFAULT FALSE`,
    `INSERT INTO ${t.ownerPrefs} (owner_id, overview_enabled, updated_at)
     SELECT owner_id, TRUE, MAX(updated_at)
     FROM ${t.coordinators}
     GROUP BY owner_id
     ON CONFLICT (owner_id) DO UPDATE SET overview_enabled = TRUE`,
  ];
}
