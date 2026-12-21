import type { DatabaseSync, SQLInputValue } from 'node:sqlite';
import { matterLimits } from './schemas.ts';

export const OPEN_DELEGATION_SQL = "status NOT IN ('completed','cancelled')";

const BOOLEAN_COLUMNS = new Set([
  'pending_callback',
  'auto_group_enabled',
  'worktree_managed',
  'locked_standalone',
  'manual_override',
]);

export function initializeMattersSchema(db: DatabaseSync) {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    CREATE TABLE IF NOT EXISTS matters (
      id TEXT PRIMARY KEY, title TEXT NOT NULL, summary TEXT NOT NULL,
      parent_id TEXT REFERENCES matters(id), status TEXT NOT NULL DEFAULT 'active',
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS matter_project_roots (
      matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE, root_key TEXT NOT NULL,
      display_path TEXT NOT NULL, added_at TEXT NOT NULL, added_by_request_id TEXT,
      PRIMARY KEY(matter_id,root_key));
    CREATE INDEX IF NOT EXISTS matter_root_lookup ON matter_project_roots(root_key);
    CREATE TABLE IF NOT EXISTS matter_intake_roots (
      request_id TEXT NOT NULL, matter_id TEXT NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
      root_key TEXT NOT NULL, PRIMARY KEY(request_id, root_key));
    CREATE TABLE IF NOT EXISTS matter_intake_records (
      request_id TEXT PRIMARY KEY, session_id TEXT UNIQUE, cwd TEXT NOT NULL, root_key TEXT,
      granularity TEXT NOT NULL, decision TEXT, pending_json TEXT, target_matter_id TEXT,
      target_supervisor_id TEXT, duplicate_session_id TEXT, created_matter_id TEXT, created_title TEXT,
      created_delegation_id TEXT, suggestion_json TEXT, suggestion_shown_at TEXT,
      suggestion_dismissed_at TEXT, undone_at TEXT, locked_standalone INTEGER NOT NULL DEFAULT 0,
      input_rev INTEGER NOT NULL DEFAULT 0, manual_override INTEGER NOT NULL DEFAULT 0,
      pending_wakeup_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS matter_intake_interruptions (
      session_id TEXT PRIMARY KEY, reason TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS matter_memory (
      matter_id TEXT REFERENCES matters(id) ON DELETE CASCADE, key TEXT, title TEXT NOT NULL,
      content TEXT NOT NULL, updated_by TEXT, updated_at TEXT NOT NULL, PRIMARY KEY(matter_id,key));
    CREATE TABLE IF NOT EXISTS matter_sessions (
      session_id TEXT PRIMARY KEY, matter_id TEXT NOT NULL REFERENCES matters(id),
      role TEXT NOT NULL, context_mode TEXT NOT NULL, work_state TEXT NOT NULL DEFAULT 'active',
      summary TEXT, tags_json TEXT, indexed_at TEXT, indexed_by TEXT, indexed_session_updated_at TEXT,
      introduced_request_id TEXT);
    CREATE INDEX IF NOT EXISTS matter_roster ON matter_sessions(matter_id);
    CREATE TABLE IF NOT EXISTS matter_settings (
      id INTEGER PRIMARY KEY CHECK(id=1), auto_group_enabled INTEGER NOT NULL DEFAULT 1,
      auto_group_granularity TEXT NOT NULL DEFAULT 'project', dispatch_profiles_json TEXT NOT NULL DEFAULT '{}');
    INSERT OR IGNORE INTO matter_settings(id) VALUES (1);
    CREATE TABLE IF NOT EXISTS matter_delegations (
      id TEXT PRIMARY KEY, matter_id TEXT NOT NULL REFERENCES matters(id),
      supervisor_session_id TEXT NOT NULL, child_session_id TEXT NOT NULL, goal TEXT NOT NULL,
      acceptance_criteria TEXT, status TEXT NOT NULL DEFAULT 'active',
      auto_rounds INTEGER NOT NULL DEFAULT 0, max_auto_rounds INTEGER NOT NULL DEFAULT ${matterLimits.defaultMaxAutoRounds},
      input_rev INTEGER NOT NULL DEFAULT 1, result_rev INTEGER NOT NULL DEFAULT 0, result_turn_id TEXT,
      review_rev INTEGER NOT NULL DEFAULT 0, reviewed_result_rev INTEGER NOT NULL DEFAULT 0,
      reviewed_result_turn_id TEXT,
      callback_request_id TEXT, callback_kind TEXT, pending_callback INTEGER NOT NULL DEFAULT 0,
      last_child_activity TEXT, last_summary TEXT, escalation_json TEXT,
      dispatch_mode TEXT NOT NULL DEFAULT 'work', cwd TEXT NOT NULL, device_id TEXT,
      worktree_path TEXT, worktree_branch TEXT, worktree_repo_root TEXT, worktree_managed INTEGER NOT NULL DEFAULT 0,
      worktree_base_branch TEXT, worktree_base_commit TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE UNIQUE INDEX IF NOT EXISTS one_supervisor ON matter_delegations(child_session_id) WHERE ${OPEN_DELEGATION_SQL};
    CREATE INDEX IF NOT EXISTS supervisor ON matter_delegations(supervisor_session_id) WHERE ${OPEN_DELEGATION_SQL};
    CREATE TABLE IF NOT EXISTS matter_delegation_inputs (
      delegation_id TEXT REFERENCES matter_delegations(id), request_id TEXT, state TEXT NOT NULL,
      delivery TEXT NOT NULL, turn_id TEXT, queued_id TEXT, client_message_id TEXT, text_preview TEXT,
      PRIMARY KEY(delegation_id,request_id));
    CREATE TABLE IF NOT EXISTS matter_delegation_reviews (
      delegation_id TEXT REFERENCES matter_delegations(id), round INTEGER NOT NULL, review_rev INTEGER NOT NULL,
      decision TEXT NOT NULL, summary TEXT NOT NULL, findings_json TEXT NOT NULL,
      revision_message TEXT, options_json TEXT, created_at TEXT NOT NULL,
      PRIMARY KEY(delegation_id,round), UNIQUE(delegation_id, review_rev));
  `);
  try {
    db.exec('ALTER TABLE matter_project_roots ADD COLUMN added_by_request_id TEXT');
  } catch {
    // Column already exists on fresh or migrated databases.
  }
  try {
    db.exec('ALTER TABLE matter_intake_records ADD COLUMN pending_wakeup_json TEXT');
  } catch {
    // Column already exists on fresh or migrated databases.
  }
  try {
    db.exec(`
      ALTER TABLE matter_delegations ADD COLUMN reviewed_result_turn_id TEXT;
      UPDATE matter_delegations
      SET reviewed_result_turn_id = result_turn_id
      WHERE reviewed_result_turn_id IS NULL
        AND result_turn_id IS NOT NULL
        AND reviewed_result_rev > 0
        AND reviewed_result_rev = result_rev;
    `);
  } catch {
    // Column already exists on fresh or migrated databases.
  }
}

export function queryRows<T>(db: DatabaseSync, sql: string, ...params: SQLInputValue[]): T[] {
  return db
    .prepare(sql)
    .all(...params)
    .map((row) => {
      const data: Record<string, unknown> = {};
      for (const [key, value] of Object.entries(row)) {
        if (value === null && key !== 'parent_id') continue;
        const name = key
          .replace(/_json$/, '')
          .replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
        data[name] = key.endsWith('_json')
          ? JSON.parse(String(value))
          : BOOLEAN_COLUMNS.has(key)
            ? Boolean(value)
            : value;
      }
      return data as T;
    });
}
