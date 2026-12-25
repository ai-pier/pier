import type { Activity } from '@ai-pier/core';
import type { SessionHealthSnapshot, SessionSuccessionCandidate } from '@ai-pier/core/plugin';
import {
  DEFAULT_LIGHTWEIGHT_DAILY_CONFIG,
  DEFAULT_LIGHTWEIGHT_DAILY_THRESHOLDS,
  DEFAULT_SUCCESSION_THRESHOLDS,
  type SuccessionCalibrationStatus,
  type SuccessionGroupPreset,
  type SuccessionPolicy,
  type SuccessionProfileMode,
  type SuccessionStrategyProfile,
  type SuccessionThresholds,
} from './model.ts';

export interface ResolvedDailyRolloverConfig {
  rolloverHour: number;
  idleMinutes: number;
  minTurns: number;
  minDistinctScopes: number;
  minTotalChars: number;
  maxAgeDays: number;
  minTurnsForMaxAge: number;
}

export interface ResolvedSuccessionProfile {
  profile: SuccessionStrategyProfile;
  mode: SuccessionProfileMode;
  calibrationStatus: SuccessionCalibrationStatus;
  preset: SuccessionGroupPreset;
  dailyRollover?: ResolvedDailyRolloverConfig;
  thresholds: SuccessionThresholds;
  graceMinutes: number;
  quietWindowMinutes: number;
  distillBeforeCutover: boolean;
}

/**
 * Case-insensitive wildcard (`*`) / substring matcher for model IDs.
 * Fail-closed: an unknown/empty model NEVER matches a concrete `modelPattern`.
 */
export function matchesModelPattern(
  model: string | undefined,
  pattern: string | undefined,
): boolean {
  const trimmedPattern = pattern?.trim();
  if (!trimmedPattern || trimmedPattern === '*') return true;
  const normalizedModel = model?.trim().toLowerCase();
  if (!normalizedModel) return false;
  const normalizedPattern = trimmedPattern.toLowerCase();
  if (!normalizedPattern.includes('*')) {
    return normalizedModel.includes(normalizedPattern);
  }
  const escaped = normalizedPattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`, 'i').test(normalizedModel);
}

/**
 * Resolve the effective `(runtime × model)` profile from `policy.profiles`.
 * Priority:
 *   4: exact agent + concrete modelPattern
 *   3: exact agent + any model
 *   2: any agent + concrete modelPattern
 *   1: fallback (any agent + any model)
 * Unknown models never match a concrete modelPattern and safely fall back to
 * `experimental + remind_only`.
 */
export function resolveSuccessionProfile(
  policy: SuccessionPolicy,
  target: { agent?: string; model?: string; groupId?: string },
): ResolvedSuccessionProfile {
  const targetAgent = target.agent?.trim().toLowerCase();
  const targetModel = target.model?.trim();

  let bestProfile: SuccessionStrategyProfile | undefined;
  let bestScore = -1;

  for (const profile of policy.profiles) {
    const profileAgent = profile.agent?.trim().toLowerCase();
    const hasAgent = Boolean(profileAgent && profileAgent !== '*');
    if (hasAgent && profileAgent !== targetAgent) continue;

    const pattern = profile.modelPattern?.trim();
    const hasModel = Boolean(pattern && pattern !== '*');
    if (hasModel && !matchesModelPattern(targetModel, pattern)) continue;

    const score = (hasAgent ? 2 : 0) + (hasModel ? 1 : 0);
    if (score > bestScore) {
      bestScore = score;
      bestProfile = profile;
    }
  }

  const chosen: SuccessionStrategyProfile = bestProfile ?? {
    id: 'default',
    label: '默认兜底（未实测运行时/模型）',
    mode: 'remind_only',
    calibrationStatus: 'experimental',
  };

  const baseThresholds: SuccessionThresholds = {
    ...DEFAULT_SUCCESSION_THRESHOLDS,
    ...policy.thresholds,
    ...(chosen.thresholds ?? {}),
  };

  const groupId = target.groupId?.trim();
  const groupOverride = groupId ? policy.groupOverrides?.[groupId] : undefined;

  let preset: SuccessionGroupPreset = 'coding';
  let mode: SuccessionProfileMode = chosen.mode;
  let thresholds: SuccessionThresholds = baseThresholds;
  let dailyRollover: ResolvedDailyRolloverConfig | undefined;

  if (groupOverride) {
    preset = groupOverride.preset;
    if (preset === 'disabled') {
      mode = 'disabled';
    } else if (preset === 'remind_only') {
      mode = 'remind_only';
      if (groupOverride.thresholds) {
        thresholds = { ...baseThresholds, ...groupOverride.thresholds };
      }
    } else if (preset === 'lightweight_daily') {
      // Strictly preserve the (runtime × model) calibration gate: never upgrade remind_only/disabled to auto.
      mode = chosen.mode;
      thresholds = {
        ...baseThresholds,
        ...DEFAULT_LIGHTWEIGHT_DAILY_THRESHOLDS,
        ...(groupOverride.thresholds ?? {}),
      };
      dailyRollover = {
        rolloverHour:
          groupOverride.dailyRolloverHour ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyRolloverHour,
        idleMinutes:
          groupOverride.dailyIdleMinutes ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyIdleMinutes,
        minTurns: groupOverride.dailyMinTurns ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyMinTurns,
        minDistinctScopes:
          groupOverride.dailyMinDistinctScopes ??
          DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyMinDistinctScopes,
        minTotalChars:
          groupOverride.dailyMinTotalChars ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyMinTotalChars,
        maxAgeDays:
          groupOverride.dailyMaxAgeDays ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyMaxAgeDays,
        minTurnsForMaxAge:
          groupOverride.dailyMinTurnsForMaxAge ??
          DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyMinTurnsForMaxAge,
      };
    } else if (groupOverride.thresholds) {
      thresholds = { ...baseThresholds, ...groupOverride.thresholds };
    }
  }

  return {
    profile: chosen,
    mode,
    calibrationStatus: chosen.calibrationStatus,
    preset,
    ...(dailyRollover && { dailyRollover }),
    thresholds,
    graceMinutes: chosen.graceMinutes ?? policy.graceMinutes,
    quietWindowMinutes: chosen.quietWindowMinutes ?? policy.quietWindowMinutes,
    distillBeforeCutover: chosen.distillBeforeCutover ?? policy.distillBeforeCutover,
  };
}

/**
 * Compute a local-timezone logical day key (`YYYY-MM-DD`) anchored at `rolloverHour` (0..23).
 * Timestamps before `rolloverHour` belong to the previous calendar day.
 */
export function logicalDayKey(timestampMs: number, rolloverHour = 4): string {
  const clampedHour = Math.max(0, Math.min(23, Math.trunc(rolloverHour)));
  const d = new Date(timestampMs);
  const shifted = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (d.getHours() < clampedHour) {
    shifted.setDate(shifted.getDate() - 1);
  }
  const y = shifted.getFullYear();
  const m = String(shifted.getMonth() + 1).padStart(2, '0');
  const day = String(shifted.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export type ThresholdSeverity = 'healthy' | 'notice' | 'retire';

export interface DimensionFinding {
  dimension:
    | 'context'
    | 'compaction'
    | 'disk'
    | 'lifecycle'
    | 'volume'
    | 'breadth'
    | 'daily_rollover';
  severity: 'notice' | 'retire';
  code: string;
  message: string;
}

export interface EvaluateRetirementOptions {
  nowMs?: number;
  dailyRollover?: ResolvedDailyRolloverConfig;
}

export interface RetirementEvaluation {
  shouldPropose: boolean;
  severity: ThresholdSeverity;
  redCount: number;
  yellowCount: number;
  hasDailyRolloverFinding: boolean;
  findings: DimensionFinding[];
  reasons: string[];
}

function isSqliteRuntime(agent?: string): boolean {
  if (!agent) return false;
  const lower = agent.toLowerCase();
  return lower.includes('agy');
}

function contextTier(windowTokens?: number): '200k' | 'medium' | 'large' {
  if (windowTokens !== undefined && windowTokens >= 450_000) return 'large';
  if (windowTokens !== undefined && windowTokens > 250_000) return 'medium';
  return '200k';
}

function formatK(tokens: number): string {
  return `${Math.round(tokens / 1000)}k`;
}

function formatMb(bytes: number): string {
  return `${Math.round(bytes / (1024 * 1024))}MB`;
}

/**
 * Evaluate a 4-dimension orthogonal health snapshot against persistent policy thresholds.
 * Triggers retirement proposal when:
 *   - ANY single red (retire) threshold is breached, OR
 *   - AT LEAST 2 yellow (notice) dimensions are breached simultaneously.
 */
export function evaluateRetirementThresholds(
  snapshot: SessionHealthSnapshot,
  thresholds: SuccessionThresholds,
  opts?: EvaluateRetirementOptions,
): RetirementEvaluation {
  const findings: DimensionFinding[] = [];
  const tier = contextTier(snapshot.contextWindowTokens);

  // Dimension 1: Active context tokens (window-tier adaptive)
  if (snapshot.activeContextTokens !== undefined && snapshot.activeContextTokens > 0) {
    const noticeCap =
      tier === 'large'
        ? thresholds.contextLargeNoticeTokens
        : tier === 'medium'
          ? thresholds.contextMediumNoticeTokens
          : thresholds.context200kNoticeTokens;
    const retireCap =
      tier === 'large'
        ? thresholds.contextLargeRetireTokens
        : tier === 'medium'
          ? thresholds.contextMediumRetireTokens
          : thresholds.context200kRetireTokens;
    if (snapshot.activeContextTokens >= retireCap) {
      findings.push({
        dimension: 'context',
        severity: 'retire',
        code: 'active_context_retire',
        message: `活跃上下文达 ${formatK(snapshot.activeContextTokens)}（阈值 ${formatK(retireCap)}）`,
      });
    } else if (snapshot.activeContextTokens >= noticeCap) {
      findings.push({
        dimension: 'context',
        severity: 'notice',
        code: 'active_context_notice',
        message: `活跃上下文达 ${formatK(snapshot.activeContextTokens)}（提醒线 ${formatK(noticeCap)}）`,
      });
    }
  }

  // Dimension 2: Compaction count & post-compaction floor
  const compactNotice =
    tier === 'large' ? thresholds.compactionLargeNoticeCount : thresholds.compaction200kNoticeCount;
  const compactRetire =
    tier === 'large' ? thresholds.compactionLargeRetireCount : thresholds.compaction200kRetireCount;
  const countRed =
    snapshot.compactionCount !== undefined && snapshot.compactionCount >= compactRetire;
  const floorRed =
    snapshot.postCompactFloorTokens !== undefined &&
    snapshot.postCompactFloorTokens >= thresholds.postCompactFloorRetireTokens;
  const countYellow =
    snapshot.compactionCount !== undefined && snapshot.compactionCount >= compactNotice;
  const floorYellow =
    snapshot.postCompactFloorTokens !== undefined &&
    snapshot.postCompactFloorTokens >= thresholds.postCompactFloorNoticeTokens;

  if (countRed || floorRed) {
    const parts: string[] = [];
    if (countRed) parts.push(`已压缩 ${snapshot.compactionCount} 次`);
    if (floorRed) parts.push(`压后地板 ${formatK(snapshot.postCompactFloorTokens!)}`);
    findings.push({
      dimension: 'compaction',
      severity: 'retire',
      code: 'compaction_retire',
      message: parts.join(' / '),
    });
  } else if (countYellow || floorYellow) {
    const parts: string[] = [];
    if (countYellow) parts.push(`已压缩 ${snapshot.compactionCount} 次`);
    if (floorYellow) parts.push(`压后地板 ${formatK(snapshot.postCompactFloorTokens!)}`);
    findings.push({
      dimension: 'compaction',
      severity: 'notice',
      code: 'compaction_notice',
      message: parts.join(' / '),
    });
  }

  // Dimension 3: Native transcript disk volume (JSONL vs SQLite)
  if (snapshot.diskBytes !== undefined && snapshot.diskBytes > 0) {
    const isSqlite = isSqliteRuntime(snapshot.agent);
    const diskNotice = isSqlite
      ? thresholds.diskSqliteNoticeBytes
      : thresholds.diskJsonlNoticeBytes;
    const diskRetire = isSqlite
      ? thresholds.diskSqliteRetireBytes
      : thresholds.diskJsonlRetireBytes;
    if (snapshot.diskBytes >= diskRetire) {
      findings.push({
        dimension: 'disk',
        severity: 'retire',
        code: 'disk_size_retire',
        message: `会话存储达 ${formatMb(snapshot.diskBytes)}（阈值 ${formatMb(diskRetire)}）`,
      });
    } else if (snapshot.diskBytes >= diskNotice) {
      findings.push({
        dimension: 'disk',
        severity: 'notice',
        code: 'disk_size_notice',
        message: `会话存储达 ${formatMb(snapshot.diskBytes)}（提醒线 ${formatMb(diskNotice)}）`,
      });
    }
  }

  // Dimension 4: Lifecycle depth (human turns or model calls)
  const turnsRed =
    snapshot.humanTurns !== undefined && snapshot.humanTurns >= thresholds.humanTurnsRetire;
  const callsRed =
    snapshot.callCount !== undefined && snapshot.callCount >= thresholds.callCountRetire;
  const turnsYellow =
    snapshot.humanTurns !== undefined && snapshot.humanTurns >= thresholds.humanTurnsNotice;
  const callsYellow =
    snapshot.callCount !== undefined && snapshot.callCount >= thresholds.callCountNotice;

  if (turnsRed || callsRed) {
    const parts: string[] = [];
    if (turnsRed) parts.push(`累计 ${snapshot.humanTurns} 轮`);
    if (callsRed) parts.push(`调用 ${snapshot.callCount} 次`);
    findings.push({
      dimension: 'lifecycle',
      severity: 'retire',
      code: 'lifecycle_retire',
      message: parts.join(' / '),
    });
  } else if (turnsYellow || callsYellow) {
    const parts: string[] = [];
    if (turnsYellow) parts.push(`累计 ${snapshot.humanTurns} 轮`);
    if (callsYellow) parts.push(`调用 ${snapshot.callCount} 次`);
    findings.push({
      dimension: 'lifecycle',
      severity: 'notice',
      code: 'lifecycle_notice',
      message: parts.join(' / '),
    });
  }

  // Dimension 5: Runtime-agnostic volume (total conversation characters — opt-in only)
  if (
    snapshot.totalChars !== undefined &&
    snapshot.totalChars > 0 &&
    (thresholds.totalCharsNotice !== undefined || thresholds.totalCharsRetire !== undefined)
  ) {
    if (
      thresholds.totalCharsRetire !== undefined &&
      snapshot.totalChars >= thresholds.totalCharsRetire
    ) {
      findings.push({
        dimension: 'volume',
        severity: 'retire',
        code: 'total_chars_retire',
        message: `会话总字数达 ${formatK(snapshot.totalChars)} 字符（阈值 ${formatK(thresholds.totalCharsRetire)}）`,
      });
    } else if (
      thresholds.totalCharsNotice !== undefined &&
      snapshot.totalChars >= thresholds.totalCharsNotice
    ) {
      findings.push({
        dimension: 'volume',
        severity: 'notice',
        code: 'total_chars_notice',
        message: `会话总字数达 ${formatK(snapshot.totalChars)} 字符（提醒线 ${formatK(thresholds.totalCharsNotice)}）`,
      });
    }
  }

  // Dimension 6: Cross-topic / multi-scope breadth (opt-in only)
  if (
    snapshot.distinctScopes !== undefined &&
    snapshot.distinctScopes > 0 &&
    (thresholds.distinctScopesNotice !== undefined || thresholds.distinctScopesRetire !== undefined)
  ) {
    if (
      thresholds.distinctScopesRetire !== undefined &&
      snapshot.distinctScopes >= thresholds.distinctScopesRetire
    ) {
      findings.push({
        dimension: 'breadth',
        severity: 'retire',
        code: 'distinct_scopes_retire',
        message: `跨话题/来源达 ${snapshot.distinctScopes} 个（阈值 ${thresholds.distinctScopesRetire}）`,
      });
    } else if (
      thresholds.distinctScopesNotice !== undefined &&
      snapshot.distinctScopes >= thresholds.distinctScopesNotice
    ) {
      findings.push({
        dimension: 'breadth',
        severity: 'notice',
        code: 'distinct_scopes_notice',
        message: `跨话题/来源达 ${snapshot.distinctScopes} 个（提醒线 ${thresholds.distinctScopesNotice}）`,
      });
    }
  }

  // Dimension 7: Lightweight logical-day rollover with minimum activity gate (only when explicitly enabled)
  const daily = opts?.dailyRollover;
  if (daily && snapshot.sessionCreatedAt) {
    const createdAtMs = Date.parse(snapshot.sessionCreatedAt);
    const nowMs = opts?.nowMs ?? Date.now();
    if (
      !Number.isNaN(createdAtMs) &&
      logicalDayKey(nowMs, daily.rolloverHour) > logicalDayKey(createdAtMs, daily.rolloverHour)
    ) {
      const activityReasons: string[] = [];
      if ((snapshot.compactionCount ?? 0) >= 1) {
        activityReasons.push(`已压缩 ${snapshot.compactionCount} 次`);
      }
      if ((snapshot.humanTurns ?? 0) >= daily.minTurns) {
        activityReasons.push(`累计 ${snapshot.humanTurns} 轮`);
      }
      if ((snapshot.distinctScopes ?? 0) >= daily.minDistinctScopes) {
        activityReasons.push(`跨话题 ${snapshot.distinctScopes} 个`);
      }
      if ((snapshot.totalChars ?? 0) >= daily.minTotalChars) {
        activityReasons.push(`总字数 ${formatK(snapshot.totalChars!)} 字符`);
      }
      const ageDays = Math.max(0, (nowMs - createdAtMs) / 86_400_000);
      if (ageDays >= daily.maxAgeDays && (snapshot.humanTurns ?? 0) >= daily.minTurnsForMaxAge) {
        activityReasons.push(`运行 ${Math.floor(ageDays)} 天且达 ${snapshot.humanTurns} 轮`);
      }
      if (activityReasons.length > 0) {
        findings.push({
          dimension: 'daily_rollover',
          severity: 'retire',
          code: 'daily_rollover_retire',
          message: `已跨逻辑日切点（${String(daily.rolloverHour).padStart(2, '0')}:00）且满足活跃门槛（${activityReasons.join(' / ')}）`,
        });
      }
    }
  }

  const redCount = findings.filter((f) => f.severity === 'retire').length;
  const yellowCount = findings.filter((f) => f.severity === 'notice').length;
  const hasDailyRolloverFinding = findings.some((f) => f.dimension === 'daily_rollover');
  const shouldPropose = redCount >= 1 || yellowCount >= 2;
  const severity: ThresholdSeverity = shouldPropose
    ? 'retire'
    : yellowCount >= 1
      ? 'notice'
      : 'healthy';

  return {
    shouldPropose,
    severity,
    redCount,
    yellowCount,
    hasDailyRolloverFinding,
    findings,
    reasons: findings.map((f) => f.message),
  };
}

export interface AutoCutoverGateInput {
  policy: SuccessionPolicy;
  candidate: SessionSuccessionCandidate;
  activity?: Activity;
  lastActivityAtMs?: number;
  nowMs: number;
  profileMode?: SuccessionProfileMode;
  quietWindowMinutes?: number;
  isDailyRollover?: boolean;
  dailyIdleMinutes?: number;
}

export interface AutoCutoverGateResult {
  allowed: boolean;
  reason?:
    | 'auto_disabled'
    | 'profile_not_auto'
    | 'group_exempt'
    | 'cutover_blocked'
    | 'session_not_idle'
    | 'quiet_window_not_met';
  retryAfterMs?: number;
}

/**
 * Check all safety & KV-Cache boundary gates before auto-executing a due proposal:
 * 1. Global autoEnabled is true, matched profile mode === 'auto', & group is not exempt.
 * 2. Adapter reports isCutoverBlocked === false.
 * 3. Session activity.state === 'idle' (never interrupt running/waiting-approval/waiting-input).
 * 4. Elapsed quiet time since last human/turn activity >= quietWindowMinutes (default 5m,
 *    aligned with KV Cache 5m TTL cliff so zero warm cache is wasted).
 */
export function evaluateAutoCutoverGate(input: AutoCutoverGateInput): AutoCutoverGateResult {
  const { policy, candidate, activity, lastActivityAtMs, nowMs, profileMode } = input;
  if (!policy.autoEnabled) {
    return { allowed: false, reason: 'auto_disabled' };
  }
  if (profileMode && profileMode !== 'auto') {
    return { allowed: false, reason: 'profile_not_auto' };
  }
  if (policy.exemptGroupIds.includes(candidate.groupId)) {
    return { allowed: false, reason: 'group_exempt' };
  }
  if (candidate.isCutoverBlocked) {
    return { allowed: false, reason: 'cutover_blocked', retryAfterMs: 60_000 };
  }
  if (!activity || activity.state !== 'idle') {
    return { allowed: false, reason: 'session_not_idle', retryAfterMs: 30_000 };
  }
  if (activity.waiting && activity.waiting.length > 0) {
    return { allowed: false, reason: 'session_not_idle', retryAfterMs: 30_000 };
  }
  const baseQuietMin = input.quietWindowMinutes ?? policy.quietWindowMinutes;
  const quietMin = input.isDailyRollover
    ? Math.max(
        baseQuietMin,
        input.dailyIdleMinutes ?? DEFAULT_LIGHTWEIGHT_DAILY_CONFIG.dailyIdleMinutes,
      )
    : baseQuietMin;
  const quietMs = Math.max(0, quietMin) * 60_000;
  if (quietMs > 0 && lastActivityAtMs !== undefined) {
    const elapsed = nowMs - lastActivityAtMs;
    if (elapsed < quietMs) {
      return {
        allowed: false,
        reason: 'quiet_window_not_met',
        retryAfterMs: Math.max(1_000, quietMs - elapsed),
      };
    }
  }
  return { allowed: true };
}
