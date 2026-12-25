import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import {
  WORLD_ACHIEVEMENTS,
  WORLD_MAX_FEED_EVENTS,
  formatLocalDayKey,
  type WorldAchievementState,
  type WorldBuildingGrowthRecord,
  type WorldBuildingLayout,
  type WorldDailyStats,
  type WorldDeliveryDigestItem,
  type WorldEventKind,
  type WorldFeedEvent,
  type WorldPreferencesPatch,
  type WorldProfile,
  type WorldSessionReadRecord,
  type WorldSkin,
} from './model.ts';
import {
  appendDeliverySql,
  listDeliveriesSql,
  listSessionReadsSql,
  markSessionCompletedSql,
  markSessionsReadSql,
  type AppendDeliveryInput,
} from './store-activity.ts';
import { WORLD_SQLITE_SCHEMA } from './store-schema.ts';

interface ProfileRow {
  owner_id: string;
  skin: string;
  power_save: number;
  show_floating_text: number;
  sound_enabled?: number;
  xp: number;
  credits: number;
  completed_turns: number;
  resolved_approvals: number;
  sessions_created: number;
  streak_days: number;
  last_active_date: string | null;
  updated_at: string;
}

interface LayoutRow {
  group_key: string;
  grid_x: number;
  grid_y: number;
  updated_at: string;
}

interface AchievementRow {
  achievement_id: string;
  unlocked_at: string;
}

interface DailyRow {
  day_key: string;
  completed_turns: number;
  resolved_approvals: number;
  sessions_created: number;
  xp_earned: number;
  credits_earned: number;
  peak_workers: number;
}

interface FeedRow {
  id: string;
  kind: string;
  session_id: string | null;
  building_key: string | null;
  xp_delta: number;
  credits_delta: number;
  label_cyber_zh: string;
  label_cyber_en: string;
  label_farm_zh: string;
  label_farm_en: string;
  at: string;
}

interface BuildingGrowthRow {
  group_key: string;
  first_seen_at: string;
  growth_xp: number;
  completed_turns: number;
  resolved_approvals: number;
  max_level: number;
  updated_at: string;
}

export function resolveWorldDataDir(stateDir: string): string {
  return join(stateDir, 'plugins', 'world');
}

export function worldDatabaseFile(stateDir: string): string {
  return join(resolveWorldDataDir(stateDir), 'world.sqlite');
}

function normalizeOwnerId(ownerId?: string): string {
  const clean = ownerId?.trim();
  return clean && clean.length > 0 ? clean : 'default';
}

function normalizeSkin(raw: string): WorldSkin {
  if (raw === 'farm' || raw === 'raft') return raw;
  return 'cyber';
}

function mapProfileRow(row: ProfileRow): WorldProfile {
  return {
    ownerId: row.owner_id,
    skin: normalizeSkin(row.skin),
    powerSave: row.power_save !== 0,
    showFloatingText: row.show_floating_text !== 0,
    soundEnabled: (row.sound_enabled ?? 0) !== 0,
    xp: row.xp,
    credits: row.credits,
    completedTurns: row.completed_turns,
    resolvedApprovals: row.resolved_approvals,
    sessionsCreated: row.sessions_created,
    streakDays: row.streak_days,
    lastActiveDate: row.last_active_date,
    updatedAt: row.updated_at,
  };
}

export interface RecordProgressInput {
  ownerId?: string;
  xpDelta?: number;
  creditsDelta?: number;
  completedTurnsDelta?: number;
  resolvedApprovalsDelta?: number;
  sessionsCreatedDelta?: number;
  peakWorkers?: number;
  now?: Date;
}

export interface AppendFeedInput {
  ownerId?: string;
  kind: WorldEventKind;
  sessionId?: string;
  buildingKey?: string;
  xpDelta?: number;
  creditsDelta?: number;
  labelCyberZh: string;
  labelCyberEn: string;
  labelFarmZh: string;
  labelFarmEn: string;
  at?: string;
}

export class WorldStore {
  private readonly db: DatabaseSync;

  constructor(stateDir: string) {
    const dir = resolveWorldDataDir(stateDir);
    mkdirSync(dir, { recursive: true });
    this.db = new DatabaseSync(worldDatabaseFile(stateDir));
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(WORLD_SQLITE_SCHEMA);
    // Safe forward migration for existing SQLite databases created before sound_enabled
    const cols = this.db.prepare('PRAGMA table_info(world_profile)').all() as Array<{
      name?: string;
    }>;
    if (!cols.some((c) => c.name === 'sound_enabled')) {
      this.db.exec(
        'ALTER TABLE world_profile ADD COLUMN sound_enabled INTEGER NOT NULL DEFAULT 0;',
      );
    }
  }

  getProfile(ownerId?: string): WorldProfile {
    const owner = normalizeOwnerId(ownerId);
    const existing = this.db
      .prepare('SELECT * FROM world_profile WHERE owner_id = ?')
      .get(owner) as ProfileRow | undefined;
    if (existing) return mapProfileRow(existing);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_profile (
          owner_id, skin, power_save, show_floating_text, sound_enabled, xp, credits,
          completed_turns, resolved_approvals, sessions_created, streak_days,
          last_active_date, updated_at
        ) VALUES (?, 'cyber', 0, 1, 0, 0, 0, 0, 0, 0, 0, NULL, ?)`,
      )
      .run(owner, now);
    return {
      ownerId: owner,
      skin: 'cyber',
      powerSave: false,
      showFloatingText: true,
      soundEnabled: false,
      xp: 0,
      credits: 0,
      completedTurns: 0,
      resolvedApprovals: 0,
      sessionsCreated: 0,
      streakDays: 0,
      lastActiveDate: null,
      updatedAt: now,
    };
  }

  updatePreferences(ownerId: string | undefined, patch: WorldPreferencesPatch): WorldProfile {
    const current = this.getProfile(ownerId);
    const nextSkin = patch.skin ?? current.skin;
    const nextPowerSave = patch.powerSave ?? current.powerSave;
    const nextFloating = patch.showFloatingText ?? current.showFloatingText;
    const nextSound = patch.soundEnabled ?? current.soundEnabled;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE world_profile
         SET skin = ?, power_save = ?, show_floating_text = ?, sound_enabled = ?, updated_at = ?
         WHERE owner_id = ?`,
      )
      .run(
        nextSkin,
        nextPowerSave ? 1 : 0,
        nextFloating ? 1 : 0,
        nextSound ? 1 : 0,
        now,
        current.ownerId,
      );
    return {
      ...current,
      skin: nextSkin,
      powerSave: nextPowerSave,
      showFloatingText: nextFloating,
      soundEnabled: nextSound,
      updatedAt: now,
    };
  }

  recordProgress(input: RecordProgressInput): { profile: WorldProfile; daily: WorldDailyStats } {
    const now = input.now ?? new Date();
    const nowIso = now.toISOString();
    const todayKey = formatLocalDayKey(now);
    const current = this.getProfile(input.ownerId);

    const xpDelta = Math.max(0, Math.floor(input.xpDelta ?? 0));
    const creditsDelta = Math.max(0, Math.floor(input.creditsDelta ?? 0));
    const turnsDelta = Math.max(0, Math.floor(input.completedTurnsDelta ?? 0));
    const approvalsDelta = Math.max(0, Math.floor(input.resolvedApprovalsDelta ?? 0));
    const createdDelta = Math.max(0, Math.floor(input.sessionsCreatedDelta ?? 0));
    const peakWorkers = Math.max(0, Math.floor(input.peakWorkers ?? 0));

    let nextStreak = current.streakDays;
    let nextActiveDate = current.lastActiveDate;
    const hasActivity = xpDelta > 0 || turnsDelta > 0 || approvalsDelta > 0 || createdDelta > 0;
    if (hasActivity) {
      if (current.lastActiveDate === todayKey) {
        nextStreak = Math.max(1, current.streakDays);
      } else {
        const yesterday = new Date(now.getTime() - 86_400_000);
        const yesterdayKey = formatLocalDayKey(yesterday);
        nextStreak = current.lastActiveDate === yesterdayKey ? current.streakDays + 1 : 1;
      }
      nextActiveDate = todayKey;
    }

    this.db
      .prepare(
        `UPDATE world_profile
         SET xp = xp + ?,
             credits = credits + ?,
             completed_turns = completed_turns + ?,
             resolved_approvals = resolved_approvals + ?,
             sessions_created = sessions_created + ?,
             streak_days = ?,
             last_active_date = ?,
             updated_at = ?
         WHERE owner_id = ?`,
      )
      .run(
        xpDelta,
        creditsDelta,
        turnsDelta,
        approvalsDelta,
        createdDelta,
        nextStreak,
        nextActiveDate,
        nowIso,
        current.ownerId,
      );

    this.db
      .prepare(
        `INSERT INTO world_daily_stats (
          owner_id, day_key, completed_turns, resolved_approvals,
          sessions_created, xp_earned, credits_earned, peak_workers
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, day_key) DO UPDATE SET
          completed_turns = completed_turns + excluded.completed_turns,
          resolved_approvals = resolved_approvals + excluded.resolved_approvals,
          sessions_created = sessions_created + excluded.sessions_created,
          xp_earned = xp_earned + excluded.xp_earned,
          credits_earned = credits_earned + excluded.credits_earned,
          peak_workers = MAX(peak_workers, excluded.peak_workers)`,
      )
      .run(
        current.ownerId,
        todayKey,
        turnsDelta,
        approvalsDelta,
        createdDelta,
        xpDelta,
        creditsDelta,
        peakWorkers,
      );

    return {
      profile: this.getProfile(current.ownerId),
      daily: this.getDailyStats(current.ownerId, todayKey),
    };
  }

  getDailyStats(ownerId?: string, dayKey: string = formatLocalDayKey()): WorldDailyStats {
    const owner = normalizeOwnerId(ownerId);
    const row = this.db
      .prepare('SELECT * FROM world_daily_stats WHERE owner_id = ? AND day_key = ?')
      .get(owner, dayKey) as DailyRow | undefined;
    if (!row) {
      return {
        dayKey,
        completedTurns: 0,
        resolvedApprovals: 0,
        sessionsCreated: 0,
        xpEarned: 0,
        creditsEarned: 0,
        peakWorkers: 0,
      };
    }
    return {
      dayKey: row.day_key,
      completedTurns: row.completed_turns,
      resolvedApprovals: row.resolved_approvals,
      sessionsCreated: row.sessions_created,
      xpEarned: row.xp_earned,
      creditsEarned: row.credits_earned,
      peakWorkers: row.peak_workers,
    };
  }

  listLayouts(ownerId?: string): WorldBuildingLayout[] {
    const owner = normalizeOwnerId(ownerId);
    const rows = this.db
      .prepare('SELECT group_key, grid_x, grid_y, updated_at FROM world_layouts WHERE owner_id = ?')
      .all(owner) as unknown as LayoutRow[];
    return rows.map((row) => ({
      groupKey: row.group_key,
      gridX: row.grid_x,
      gridY: row.grid_y,
      updatedAt: row.updated_at,
    }));
  }

  setLayout(
    ownerId: string | undefined,
    groupKey: string,
    gridX: number,
    gridY: number,
  ): WorldBuildingLayout {
    const owner = normalizeOwnerId(ownerId);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO world_layouts (owner_id, group_key, grid_x, grid_y, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(owner_id, group_key) DO UPDATE SET
           grid_x = excluded.grid_x,
           grid_y = excluded.grid_y,
           updated_at = excluded.updated_at`,
      )
      .run(owner, groupKey, gridX, gridY, now);
    return { groupKey, gridX, gridY, updatedAt: now };
  }

  resetLayouts(ownerId?: string): void {
    const owner = normalizeOwnerId(ownerId);
    this.db.prepare('DELETE FROM world_layouts WHERE owner_id = ?').run(owner);
  }

  unlockAchievement(ownerId: string | undefined, achievementId: string, nowIso?: string): boolean {
    const owner = normalizeOwnerId(ownerId);
    const def = WORLD_ACHIEVEMENTS.find((item) => item.id === achievementId);
    if (!def) return false;
    const at = nowIso ?? new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO world_achievements (owner_id, achievement_id, unlocked_at)
         VALUES (?, ?, ?)`,
      )
      .run(owner, achievementId, at);
    return Number(res.changes ?? 0) > 0;
  }

  listAchievements(ownerId?: string): WorldAchievementState[] {
    const owner = normalizeOwnerId(ownerId);
    const rows = this.db
      .prepare('SELECT achievement_id, unlocked_at FROM world_achievements WHERE owner_id = ?')
      .all(owner) as unknown as AchievementRow[];
    const unlockedMap = new Map(rows.map((row) => [row.achievement_id, row.unlocked_at]));
    return WORLD_ACHIEVEMENTS.map((def) => {
      const unlockedAt = unlockedMap.get(def.id);
      return {
        ...def,
        unlocked: Boolean(unlockedAt),
        ...(unlockedAt && { unlockedAt }),
      };
    });
  }

  appendFeed(input: AppendFeedInput): WorldFeedEvent {
    const owner = normalizeOwnerId(input.ownerId);
    const id = randomUUID().slice(0, 12);
    const at = input.at ?? new Date().toISOString();
    const xpDelta = Math.floor(input.xpDelta ?? 0);
    const creditsDelta = Math.floor(input.creditsDelta ?? 0);
    this.db
      .prepare(
        `INSERT INTO world_feed (
          id, owner_id, kind, session_id, building_key, xp_delta, credits_delta,
          label_cyber_zh, label_cyber_en, label_farm_zh, label_farm_en, at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        owner,
        input.kind,
        input.sessionId ?? null,
        input.buildingKey ?? null,
        xpDelta,
        creditsDelta,
        input.labelCyberZh,
        input.labelCyberEn,
        input.labelFarmZh,
        input.labelFarmEn,
        at,
      );

    // Keep bounded event feed per owner.
    this.db
      .prepare(
        `DELETE FROM world_feed
         WHERE owner_id = ?
           AND seq NOT IN (
             SELECT seq FROM world_feed WHERE owner_id = ? ORDER BY seq DESC LIMIT ?
           )`,
      )
      .run(owner, owner, WORLD_MAX_FEED_EVENTS);

    return {
      id,
      kind: input.kind,
      ...(input.sessionId && { sessionId: input.sessionId }),
      ...(input.buildingKey && { buildingKey: input.buildingKey }),
      xpDelta,
      creditsDelta,
      labelCyberZh: input.labelCyberZh,
      labelCyberEn: input.labelCyberEn,
      labelFarmZh: input.labelFarmZh,
      labelFarmEn: input.labelFarmEn,
      at,
    };
  }

  listFeed(ownerId?: string, limit = 20): WorldFeedEvent[] {
    const owner = normalizeOwnerId(ownerId);
    const safeLimit = Math.max(1, Math.min(WORLD_MAX_FEED_EVENTS, Math.floor(limit)));
    const rows = this.db
      .prepare(
        `SELECT id, kind, session_id, building_key, xp_delta, credits_delta,
                label_cyber_zh, label_cyber_en, label_farm_zh, label_farm_en, at
         FROM world_feed
         WHERE owner_id = ?
         ORDER BY seq DESC
         LIMIT ?`,
      )
      .all(owner, safeLimit) as unknown as FeedRow[];
    return rows.map((row) => ({
      id: row.id,
      kind: row.kind as WorldEventKind,
      ...(row.session_id && { sessionId: row.session_id }),
      ...(row.building_key && { buildingKey: row.building_key }),
      xpDelta: row.xp_delta,
      creditsDelta: row.credits_delta,
      labelCyberZh: row.label_cyber_zh,
      labelCyberEn: row.label_cyber_en,
      labelFarmZh: row.label_farm_zh,
      labelFarmEn: row.label_farm_en,
      at: row.at,
    }));
  }

  listBuildingGrowth(ownerId?: string): WorldBuildingGrowthRecord[] {
    const owner = normalizeOwnerId(ownerId);
    const rows = this.db
      .prepare(
        `SELECT group_key, first_seen_at, growth_xp, completed_turns,
                resolved_approvals, max_level, updated_at
         FROM world_building_growth
         WHERE owner_id = ?`,
      )
      .all(owner) as unknown as BuildingGrowthRow[];
    return rows.map((row) => ({
      groupKey: row.group_key,
      firstSeenAt: row.first_seen_at,
      growthXp: row.growth_xp,
      completedTurns: row.completed_turns,
      resolvedApprovals: row.resolved_approvals,
      maxLevel: Math.max(1, Math.min(4, row.max_level)) as 1 | 2 | 3 | 4,
      updatedAt: row.updated_at,
    }));
  }

  recordBuildingGrowth(input: {
    ownerId?: string;
    groupKey: string;
    xpDelta?: number;
    completedTurnsDelta?: number;
    resolvedApprovalsDelta?: number;
    observedLevel?: 1 | 2 | 3 | 4;
    nowIso?: string;
  }): void {
    const owner = normalizeOwnerId(input.ownerId);
    const now = input.nowIso ?? new Date().toISOString();
    const xpDelta = Math.max(0, Math.floor(input.xpDelta ?? 0));
    const turnsDelta = Math.max(0, Math.floor(input.completedTurnsDelta ?? 0));
    const approvalsDelta = Math.max(0, Math.floor(input.resolvedApprovalsDelta ?? 0));
    const level = input.observedLevel ?? 1;
    this.db
      .prepare(
        `INSERT INTO world_building_growth (
          owner_id, group_key, first_seen_at, growth_xp,
          completed_turns, resolved_approvals, max_level, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(owner_id, group_key) DO UPDATE SET
          growth_xp = growth_xp + excluded.growth_xp,
          completed_turns = completed_turns + excluded.completed_turns,
          resolved_approvals = resolved_approvals + excluded.resolved_approvals,
          max_level = MAX(max_level, excluded.max_level),
          updated_at = excluded.updated_at`,
      )
      .run(owner, input.groupKey, now, xpDelta, turnsDelta, approvalsDelta, level, now);
  }

  listSessionReads(ownerId?: string): WorldSessionReadRecord[] {
    return listSessionReadsSql(this.db, normalizeOwnerId(ownerId));
  }

  markSessionCompleted(ownerId: string | undefined, sessionId: string, nowIso?: string): void {
    markSessionCompletedSql(
      this.db,
      normalizeOwnerId(ownerId),
      sessionId,
      nowIso ?? new Date().toISOString(),
    );
  }

  markSessionsRead(
    ownerId: string | undefined,
    sessionIds: readonly string[],
    nowIso?: string,
  ): void {
    markSessionsReadSql(
      this.db,
      normalizeOwnerId(ownerId),
      sessionIds,
      nowIso ?? new Date().toISOString(),
    );
  }

  appendDelivery(
    input: Omit<AppendDeliveryInput, 'ownerId'> & { ownerId?: string },
  ): WorldDeliveryDigestItem {
    return appendDeliverySql(this.db, {
      ...input,
      ownerId: normalizeOwnerId(input.ownerId),
    });
  }

  listDeliveries(ownerId?: string, limit = 16): WorldDeliveryDigestItem[] {
    return listDeliveriesSql(this.db, normalizeOwnerId(ownerId), limit);
  }

  close(): void {
    this.db.close();
  }
}
