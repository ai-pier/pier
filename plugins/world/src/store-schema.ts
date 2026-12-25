export const WORLD_SQLITE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS world_profile (
    owner_id TEXT PRIMARY KEY,
    skin TEXT NOT NULL DEFAULT 'cyber',
    power_save INTEGER NOT NULL DEFAULT 0,
    show_floating_text INTEGER NOT NULL DEFAULT 1,
    sound_enabled INTEGER NOT NULL DEFAULT 0,
    xp INTEGER NOT NULL DEFAULT 0,
    credits INTEGER NOT NULL DEFAULT 0,
    completed_turns INTEGER NOT NULL DEFAULT 0,
    resolved_approvals INTEGER NOT NULL DEFAULT 0,
    sessions_created INTEGER NOT NULL DEFAULT 0,
    streak_days INTEGER NOT NULL DEFAULT 0,
    last_active_date TEXT,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS world_layouts (
    owner_id TEXT NOT NULL,
    group_key TEXT NOT NULL,
    grid_x INTEGER NOT NULL,
    grid_y INTEGER NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, group_key)
  );

  CREATE TABLE IF NOT EXISTS world_achievements (
    owner_id TEXT NOT NULL,
    achievement_id TEXT NOT NULL,
    unlocked_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, achievement_id)
  );

  CREATE TABLE IF NOT EXISTS world_daily_stats (
    owner_id TEXT NOT NULL,
    day_key TEXT NOT NULL,
    completed_turns INTEGER NOT NULL DEFAULT 0,
    resolved_approvals INTEGER NOT NULL DEFAULT 0,
    sessions_created INTEGER NOT NULL DEFAULT 0,
    xp_earned INTEGER NOT NULL DEFAULT 0,
    credits_earned INTEGER NOT NULL DEFAULT 0,
    peak_workers INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (owner_id, day_key)
  );

  CREATE TABLE IF NOT EXISTS world_feed (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    session_id TEXT,
    building_key TEXT,
    xp_delta INTEGER NOT NULL DEFAULT 0,
    credits_delta INTEGER NOT NULL DEFAULT 0,
    label_cyber_zh TEXT NOT NULL,
    label_cyber_en TEXT NOT NULL,
    label_farm_zh TEXT NOT NULL,
    label_farm_en TEXT NOT NULL,
    at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_world_feed_owner_seq
    ON world_feed (owner_id, seq DESC);

  CREATE TABLE IF NOT EXISTS world_building_growth (
    owner_id TEXT NOT NULL,
    group_key TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    growth_xp INTEGER NOT NULL DEFAULT 0,
    completed_turns INTEGER NOT NULL DEFAULT 0,
    resolved_approvals INTEGER NOT NULL DEFAULT 0,
    max_level INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, group_key)
  );

  CREATE TABLE IF NOT EXISTS world_session_reads (
    owner_id TEXT NOT NULL,
    session_id TEXT NOT NULL,
    last_completed_at TEXT,
    last_read_at TEXT,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (owner_id, session_id)
  );

  CREATE TABLE IF NOT EXISTS world_deliveries (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    owner_id TEXT NOT NULL,
    building_key TEXT NOT NULL,
    building_title TEXT NOT NULL,
    session_id TEXT,
    worker_title TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    at TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_world_deliveries_owner_seq
    ON world_deliveries (owner_id, seq DESC);

  CREATE INDEX IF NOT EXISTS idx_world_layouts_owner_updated
    ON world_layouts (owner_id, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_world_building_growth_owner_updated
    ON world_building_growth (owner_id, updated_at DESC);

  CREATE INDEX IF NOT EXISTS idx_world_session_reads_owner_updated
    ON world_session_reads (owner_id, updated_at DESC);
`;
