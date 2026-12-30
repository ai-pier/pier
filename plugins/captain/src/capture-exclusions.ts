import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import type { CaptainStore } from './store/contract.ts';

function extractTargetSessionIdFromRuleConfig(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { targetSessionId?: unknown };
    return typeof parsed?.targetSessionId === 'string' && parsed.targetSessionId.trim()
      ? parsed.targetSessionId.trim()
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Single, read-only, exitable coexistence boundary for Briefing anti-looping.
 *
 * Rules:
 * - NEVER imports or instantiates Briefing's store class (never triggers Briefing init/migrations).
 * - Opens Briefing's SQLite file in strictly read-only mode (or executes read-only PG SELECT)
 *   ONLY when Briefing storage actually exists.
 * - Reads ONLY bound coordinator session IDs and enabled rule target session IDs
 *   (zero memories, zero preferences, zero message bodies).
 * - Fails closed on unexpected read errors so protected sessions are never auto-captured.
 */
export class CaptainCaptureExclusions {
  private readonly host: PierPluginServerHost;
  private readonly store: CaptainStore;

  constructor(host: PierPluginServerHost, store: CaptainStore) {
    this.host = host;
    this.store = store;
  }

  async isExcludedFromUpstreamCapture(sessionId: string): Promise<{
    excluded: boolean;
    reason?: string;
  }> {
    // 1. Exclude all Captain sessions (active & retired generations).
    const captainSessionIds = await this.store.listAllCaptainSessionIds();
    if (captainSessionIds.includes(sessionId)) {
      return { excluded: true, reason: 'captain_session' };
    }

    // 2. Check generic host session protection contract.
    if (typeof this.host.readSessionProtection === 'function') {
      const protection = await this.host.readSessionProtection(sessionId);
      if (protection.preventAutomaticCapture) {
        return { excluded: true, reason: 'host_protected_session' };
      }
    }

    // 3. Single read-only coexistence check against Briefing coordinators & enabled rule targets.
    const briefingTargets = await this.readBriefingTargetSessionsReadOnly();
    if (briefingTargets.error) {
      this.host.log('warn', 'captain.coexistence.briefing_read_failed', {
        sessionId,
        error: briefingTargets.error,
      });
      // Fail-closed for safety when Briefing storage exists but cannot be read.
      return { excluded: true, reason: 'briefing_coexistence_read_error' };
    }
    if (briefingTargets.sessionIds.has(sessionId)) {
      return { excluded: true, reason: 'briefing_target_session' };
    }

    return { excluded: false };
  }

  private async readBriefingTargetSessionsReadOnly(): Promise<{
    sessionIds: Set<string>;
    error?: string;
  }> {
    const sessionIds = new Set<string>();

    if (this.host.database) {
      const schema = this.host.database.schema;
      try {
        const coordTable = `${schema}.pier_briefing_coordinators`;
        const rulesTable = `${schema}.pier_briefing_inbox_rules`;
        const existsRes = await this.host.database.query<{ table_name: string }>(
          `SELECT table_name FROM information_schema.tables
           WHERE table_schema = $1
             AND table_name IN ('pier_briefing_coordinators', 'pier_briefing_inbox_rules')`,
          [schema.replaceAll('"', '')],
        );
        const existingTables = new Set(existsRes.rows.map((r) => r.table_name));
        if (existingTables.has('pier_briefing_coordinators')) {
          const coords = await this.host.database.query<{ coordinator_session_id: string | null }>(
            `SELECT coordinator_session_id FROM ${coordTable} WHERE coordinator_session_id IS NOT NULL`,
          );
          for (const c of coords.rows) {
            if (c.coordinator_session_id) sessionIds.add(c.coordinator_session_id);
          }
        }
        if (existingTables.has('pier_briefing_inbox_rules')) {
          const rules = await this.host.database.query<{ config_json: string | null }>(
            `SELECT config_json FROM ${rulesTable} WHERE enabled = TRUE`,
          );
          for (const r of rules.rows) {
            const targetId = extractTargetSessionIdFromRuleConfig(r.config_json);
            if (targetId) sessionIds.add(targetId);
          }
        }
        return { sessionIds };
      } catch (err) {
        return {
          sessionIds,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }

    // SQLite path: strictly read-only, only if file already exists.
    const briefingDbPath = join(this.host.stateDir, 'plugins', 'briefing', 'briefing.sqlite');
    if (!existsSync(briefingDbPath)) {
      return { sessionIds };
    }

    let db: DatabaseSync | undefined;
    try {
      db = new DatabaseSync(briefingDbPath, { readOnly: true });
      const tables = new Set(
        (
          db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{
            name: string;
          }>
        ).map((t) => t.name),
      );
      if (tables.has('briefing_coordinators')) {
        const coords = db
          .prepare(
            'SELECT coordinator_session_id FROM briefing_coordinators WHERE coordinator_session_id IS NOT NULL',
          )
          .all() as Array<{ coordinator_session_id: string }>;
        for (const c of coords) {
          if (c.coordinator_session_id) sessionIds.add(c.coordinator_session_id);
        }
      }
      if (tables.has('briefing_inbox_rules')) {
        const rules = db
          .prepare('SELECT config_json FROM briefing_inbox_rules WHERE enabled = 1')
          .all() as Array<{ config_json: string | null }>;
        for (const r of rules) {
          const targetId = extractTargetSessionIdFromRuleConfig(r.config_json);
          if (targetId) sessionIds.add(targetId);
        }
      }
      return { sessionIds };
    } catch (err) {
      return {
        sessionIds,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      try {
        db?.close();
      } catch {
        // Ignore close errors on read-only handle.
      }
    }
  }
}
