import { nonNegativeInt } from './model.ts';

export const sessionHealthLevels = ['healthy', 'warn', 'retire'] as const;
export type SessionHealthLevel = (typeof sessionHealthLevels)[number];

export const sessionHealthStorageKinds = ['jsonl', 'sqlite', 'unknown'] as const;
export type SessionHealthStorageKind = (typeof sessionHealthStorageKinds)[number];

export const sessionHealthDimensionKeys = [
  'activeContext',
  'compaction',
  'disk',
  'lifecycle',
] as const;
export type SessionHealthDimensionKey = (typeof sessionHealthDimensionKeys)[number];

export interface SessionHealthActiveContextDimension {
  tokens: number;
  contextWindow: number;
  ratio: number;
  level: SessionHealthLevel;
}

export interface SessionHealthCompactionDimension {
  count: number;
  postCompactFloorTokens?: number;
  level: SessionHealthLevel;
}

export interface SessionHealthDiskDimension {
  bytes: number;
  storageKind: SessionHealthStorageKind;
  level: SessionHealthLevel;
}

export interface SessionHealthLifecycleDimension {
  humanTurns?: number;
  callCount?: number;
  level: SessionHealthLevel;
}

export interface SessionHealthReason {
  dimension: SessionHealthDimensionKey;
  level: Exclude<SessionHealthLevel, 'healthy'>;
  code: string;
  labelZh: string;
  labelEn: string;
}

export interface SessionHealthSummary {
  level: SessionHealthLevel;
  dimensions: {
    activeContext: SessionHealthActiveContextDimension;
    compaction: SessionHealthCompactionDimension;
    disk: SessionHealthDiskDimension;
    lifecycle: SessionHealthLifecycleDimension;
  };
  reasons: SessionHealthReason[];
}

export interface SessionHealthCallSample {
  callKey?: string;
  tsMs: number;
  runtime?: string;
  rawModel?: string;
  canonicalModel?: string;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

export interface SessionHealthDiskSnapshot {
  bytes: number;
  storageKind: SessionHealthStorageKind;
}

export interface SessionHealthInput {
  activeContextTokens: number;
  contextWindow?: number;
  runtime?: string;
  rawModel?: string;
  canonicalModel?: string;
  compactionCount?: number;
  postCompactFloorTokens?: number;
  diskBytes?: number;
  storageKind?: SessionHealthStorageKind;
  humanTurns?: number;
  callCount?: number;
}

const MB = 1024 * 1024;

export const SESSION_HEALTH_THRESHOLDS = {
  activeContext: {
    standardMaxWindow: 220_000,
    standardWarn: 80_000,
    standardRetire: 140_000,
    mediumMaxWindow: 450_000,
    mediumWarn: 120_000,
    mediumRetire: 190_000,
    largeWarn: 180_000,
    largeRetire: 320_000,
  },
  compaction: {
    warnCount: 2,
    retireCountStandard: 3,
    retireCountLarge: 4,
    warnFloorTokens: 40_000,
    retireFloorTokens: 55_000,
  },
  disk: {
    jsonlWarnBytes: 15 * MB,
    jsonlRetireBytes: 50 * MB,
    sqliteWarnBytes: 30 * MB,
    sqliteRetireBytes: 80 * MB,
  },
  lifecycle: {
    warnHumanTurns: 50,
    retireHumanTurns: 100,
    warnCallCount: 250,
    retireCallCount: 600,
  },
} as const;

const LEVEL_RANK: Record<SessionHealthLevel, number> = {
  healthy: 0,
  warn: 1,
  retire: 2,
};

export function maxHealthLevel(...levels: SessionHealthLevel[]): SessionHealthLevel {
  let best: SessionHealthLevel = 'healthy';
  for (const level of levels) {
    if (LEVEL_RANK[level] > LEVEL_RANK[best]) best = level;
  }
  return best;
}

export function inferContextWindowTokens(input: {
  runtime?: string;
  canonicalModel?: string;
  rawModel?: string;
  contextWindowOverride?: number;
}): number {
  if (
    typeof input.contextWindowOverride === 'number' &&
    Number.isFinite(input.contextWindowOverride) &&
    input.contextWindowOverride > 0
  ) {
    return Math.floor(input.contextWindowOverride);
  }
  const raw = (input.rawModel ?? '').trim().toLowerCase();
  const canonical = (input.canonicalModel ?? '').trim().toLowerCase();
  const runtime = (input.runtime ?? '').trim().toLowerCase();

  if (/(?:\[1m\]|\(1m\)|-1m\b)/i.test(raw) || /(?:\[1m\]|\(1m\)|-1m\b)/i.test(canonical)) {
    return 1_000_000;
  }
  if (/^(?:gemini-|antigravity-|gpt-4[.-]1)/i.test(canonical)) return 1_000_000;
  if (runtime === 'agy' || runtime === 'agy-app') return 512_000;
  if (/\b400k\b/i.test(raw) || /\b400k\b/i.test(canonical)) return 400_000;
  if (
    runtime === 'codex' ||
    runtime.startsWith('codex-') ||
    /^(?:gpt-5|codex-|o[34](?:-|$))/i.test(canonical)
  ) {
    return 272_000;
  }
  return 200_000;
}

export function computeCallActiveContextTokens(
  call: Pick<SessionHealthCallSample, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>,
): number {
  return (
    nonNegativeInt(call.inputTokens) +
    nonNegativeInt(call.cacheReadTokens) +
    nonNegativeInt(call.cacheWriteTokens)
  );
}

function isAgyCheckpointCall(callKey?: string): boolean {
  return typeof callKey === 'string' && callKey.includes(':CHECKPOINT:');
}

/**
 * Detect context compactions from chronologically ordered session calls by combining
 * explicit Agy CHECKPOINT steps with sawtooth active-context drop detection.
 * Transient single-call side-dips that immediately rebound to >=85% of prior context
 * are ignored so auxiliary classifier/title calls do not inflate compaction counts.
 */
export function detectCompactions(
  callsAscending: readonly SessionHealthCallSample[],
  contextWindow: number,
): { count: number; postCompactFloorTokens?: number } {
  const { standardMaxWindow, mediumMaxWindow } = SESSION_HEALTH_THRESHOLDS.activeContext;
  const minPreCompact =
    contextWindow > mediumMaxWindow ? 120_000 : contextWindow > standardMaxWindow ? 90_000 : 60_000;
  const minDrop =
    contextWindow > mediumMaxWindow ? 80_000 : contextWindow > standardMaxWindow ? 50_000 : 35_000;

  const activeItems: Array<{ tokens: number; checkpoint: boolean }> = [];
  for (const call of callsAscending) {
    const checkpoint = isAgyCheckpointCall(call.callKey);
    const tokens = computeCallActiveContextTokens(call);
    if (checkpoint || tokens > 0) activeItems.push({ tokens, checkpoint });
  }

  let count = 0;
  let postCompactFloorTokens: number | undefined;
  let prevActive = 0;
  let pendingCheckpoint = false;

  for (let i = 0; i < activeItems.length; i += 1) {
    const item = activeItems[i]!;
    if (item.checkpoint) {
      if (pendingCheckpoint) count += 1;
      pendingCheckpoint = true;
      if (item.tokens > prevActive) prevActive = item.tokens;
      continue;
    }

    const curr = item.tokens;
    let nextRegular: number | undefined;
    for (let j = i + 1; j < activeItems.length; j += 1) {
      if (!activeItems[j]!.checkpoint) {
        nextRegular = activeItems[j]!.tokens;
        break;
      }
    }

    const isTransientSideDip =
      !pendingCheckpoint &&
      prevActive >= minPreCompact &&
      curr <= prevActive * 0.55 &&
      nextRegular !== undefined &&
      nextRegular >= prevActive * 0.85;
    if (isTransientSideDip) continue;

    const isSawtoothDrop =
      prevActive >= minPreCompact && curr <= prevActive * 0.55 && prevActive - curr >= minDrop;
    const isCheckpointDrop =
      pendingCheckpoint &&
      prevActive > 0 &&
      curr <= prevActive * 0.7 &&
      prevActive - curr >= 20_000;

    if (isSawtoothDrop || isCheckpointDrop) {
      count += 1;
      postCompactFloorTokens = curr;
      pendingCheckpoint = false;
    } else if (pendingCheckpoint) {
      count += 1;
      pendingCheckpoint = false;
    }
    prevActive = curr;
  }

  if (pendingCheckpoint) count += 1;
  return { count, ...(postCompactFloorTokens !== undefined && { postCompactFloorTokens }) };
}

export function evaluateActiveContextDimension(
  tokensRaw: number,
  contextWindowRaw: number,
): SessionHealthActiveContextDimension {
  const tokens = nonNegativeInt(tokensRaw);
  const contextWindow = Math.max(1, nonNegativeInt(contextWindowRaw) || 200_000);
  const ratio = Number((tokens / contextWindow).toFixed(4));
  const t = SESSION_HEALTH_THRESHOLDS.activeContext;
  const [warnAt, retireAt] =
    contextWindow <= t.standardMaxWindow
      ? [t.standardWarn, t.standardRetire]
      : contextWindow <= t.mediumMaxWindow
        ? [t.mediumWarn, t.mediumRetire]
        : [t.largeWarn, t.largeRetire];
  const level: SessionHealthLevel =
    tokens >= retireAt ? 'retire' : tokens >= warnAt ? 'warn' : 'healthy';
  return { tokens, contextWindow, ratio, level };
}

export function evaluateCompactionDimension(input: {
  count: number;
  postCompactFloorTokens?: number;
  contextWindow: number;
}): SessionHealthCompactionDimension {
  const count = nonNegativeInt(input.count);
  const floor =
    typeof input.postCompactFloorTokens === 'number' &&
    Number.isFinite(input.postCompactFloorTokens) &&
    input.postCompactFloorTokens > 0
      ? Math.floor(input.postCompactFloorTokens)
      : undefined;
  const isLargeWindow =
    input.contextWindow > SESSION_HEALTH_THRESHOLDS.activeContext.standardMaxWindow;
  const t = SESSION_HEALTH_THRESHOLDS.compaction;
  const retireCount = isLargeWindow ? t.retireCountLarge : t.retireCountStandard;
  const level: SessionHealthLevel =
    count >= retireCount || (floor !== undefined && floor >= t.retireFloorTokens)
      ? 'retire'
      : count >= t.warnCount || (floor !== undefined && floor >= t.warnFloorTokens)
        ? 'warn'
        : 'healthy';
  return { count, ...(floor !== undefined && { postCompactFloorTokens: floor }), level };
}

export function evaluateDiskDimension(input: {
  bytes: number;
  storageKind: SessionHealthStorageKind;
}): SessionHealthDiskDimension {
  const bytes = nonNegativeInt(input.bytes);
  const { storageKind } = input;
  const t = SESSION_HEALTH_THRESHOLDS.disk;
  let level: SessionHealthLevel = 'healthy';
  if (storageKind === 'jsonl') {
    level = bytes >= t.jsonlRetireBytes ? 'retire' : bytes >= t.jsonlWarnBytes ? 'warn' : 'healthy';
  } else if (storageKind === 'sqlite') {
    level =
      bytes >= t.sqliteRetireBytes ? 'retire' : bytes >= t.sqliteWarnBytes ? 'warn' : 'healthy';
  }
  return { bytes, storageKind, level };
}

export function evaluateLifecycleDimension(input: {
  humanTurns?: number;
  callCount?: number;
}): SessionHealthLifecycleDimension {
  const humanTurns =
    typeof input.humanTurns === 'number' &&
    Number.isFinite(input.humanTurns) &&
    input.humanTurns >= 0
      ? Math.floor(input.humanTurns)
      : undefined;
  const callCount =
    typeof input.callCount === 'number' && Number.isFinite(input.callCount) && input.callCount >= 0
      ? Math.floor(input.callCount)
      : undefined;
  const t = SESSION_HEALTH_THRESHOLDS.lifecycle;
  const level: SessionHealthLevel =
    (humanTurns !== undefined && humanTurns >= t.retireHumanTurns) ||
    (callCount !== undefined && callCount >= t.retireCallCount)
      ? 'retire'
      : (humanTurns !== undefined && humanTurns >= t.warnHumanTurns) ||
          (callCount !== undefined && callCount >= t.warnCallCount)
        ? 'warn'
        : 'healthy';
  return {
    ...(humanTurns !== undefined && { humanTurns }),
    ...(callCount !== undefined && { callCount }),
    level,
  };
}

function formatCompactCount(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${Math.round(n / 1_000)}k`;
  return String(Math.round(n));
}

function formatCompactBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 * MB) return `${(bytes / (1024 * MB)).toFixed(2)} GB`;
  if (bytes >= MB) return `${(bytes / MB).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${Math.round(bytes)} B`;
}

function buildHealthReasons(dims: SessionHealthSummary['dimensions']): SessionHealthReason[] {
  const reasons: SessionHealthReason[] = [];

  if (dims.activeContext.level !== 'healthy') {
    const pct = Math.round(dims.activeContext.ratio * 100);
    const tok = formatCompactCount(dims.activeContext.tokens);
    const isRetire = dims.activeContext.level === 'retire';
    reasons.push({
      dimension: 'activeContext',
      level: dims.activeContext.level,
      code: isRetire ? 'active_context_retire' : 'active_context_warn',
      labelZh: isRetire
        ? `当前活跃上下文 ${tok}（${pct}%），冷启成本高且注意力易衰减`
        : `当前活跃上下文 ${tok}（${pct}%），收口后适合换新会话`,
      labelEn: isRetire
        ? `Active context at ${tok} (${pct}%) — high cold-cache cost & recall decay`
        : `Active context at ${tok} (${pct}%) — good to rotate after wrapping up`,
    });
  }

  if (dims.compaction.level !== 'healthy') {
    const floor = dims.compaction.postCompactFloorTokens;
    const isRetire = dims.compaction.level === 'retire';
    const floorZh = floor !== undefined ? `，压后基线 ${formatCompactCount(floor)}` : '';
    const floorEn = floor !== undefined ? `, floor ${formatCompactCount(floor)}` : '';
    reasons.push({
      dimension: 'compaction',
      level: dims.compaction.level,
      code: isRetire ? 'compaction_retire' : 'compaction_warn',
      labelZh:
        dims.compaction.count > 0
          ? `已压缩 ${dims.compaction.count} 次${floorZh}，细节易漂移`
          : `压后基线偏高（${formatCompactCount(floor ?? 0)}），剩余空间收窄`,
      labelEn:
        dims.compaction.count > 0
          ? `Compacted ${dims.compaction.count}×${floorEn} — detail drift risk`
          : `Post-compact floor at ${formatCompactCount(floor ?? 0)} — narrow headroom`,
    });
  }

  if (dims.disk.level !== 'healthy') {
    const size = formatCompactBytes(dims.disk.bytes);
    const kind = dims.disk.storageKind === 'sqlite' ? 'SQLite' : 'JSONL';
    const isRetire = dims.disk.level === 'retire';
    reasons.push({
      dimension: 'disk',
      level: dims.disk.level,
      code: isRetire ? 'disk_retire' : 'disk_warn',
      labelZh: isRetire
        ? `原生会话体积 ${size}（${kind}），读盘与刷新易变慢`
        : `原生会话体积 ${size}（${kind}），持续增长中`,
      labelEn: isRetire
        ? `Native log is ${size} (${kind}) — read & refresh latency risk`
        : `Native log is ${size} (${kind}) — growing steadily`,
    });
  }

  if (dims.lifecycle.level !== 'healthy') {
    const isRetire = dims.lifecycle.level === 'retire';
    const partsZh: string[] = [];
    const partsEn: string[] = [];
    if (dims.lifecycle.humanTurns !== undefined) {
      partsZh.push(`${dims.lifecycle.humanTurns} 轮对话`);
      partsEn.push(`${dims.lifecycle.humanTurns} turns`);
    }
    if (dims.lifecycle.callCount !== undefined) {
      partsZh.push(`${dims.lifecycle.callCount} 次调用`);
      partsEn.push(`${dims.lifecycle.callCount} calls`);
    }
    reasons.push({
      dimension: 'lifecycle',
      level: dims.lifecycle.level,
      code: isRetire ? 'lifecycle_retire' : 'lifecycle_warn',
      labelZh: `累计 ${partsZh.join(' / ')}，长周期会话易串味`,
      labelEn: `Accumulated ${partsEn.join(' / ')} — long session drift risk`,
    });
  }

  return reasons.sort((a, b) => LEVEL_RANK[b.level] - LEVEL_RANK[a.level]);
}

export function evaluateSessionHealth(input: SessionHealthInput): SessionHealthSummary {
  const contextWindow = inferContextWindowTokens({
    runtime: input.runtime,
    canonicalModel: input.canonicalModel,
    rawModel: input.rawModel,
    contextWindowOverride: input.contextWindow,
  });
  const activeContext = evaluateActiveContextDimension(input.activeContextTokens, contextWindow);
  const compaction = evaluateCompactionDimension({
    count: input.compactionCount ?? 0,
    postCompactFloorTokens: input.postCompactFloorTokens,
    contextWindow,
  });
  const disk = evaluateDiskDimension({
    bytes: input.diskBytes ?? 0,
    storageKind: input.storageKind ?? 'unknown',
  });
  const lifecycle = evaluateLifecycleDimension({
    humanTurns: input.humanTurns,
    callCount: input.callCount,
  });
  const dimensions = { activeContext, compaction, disk, lifecycle };
  const level = maxHealthLevel(activeContext.level, compaction.level, disk.level, lifecycle.level);
  return { level, dimensions, reasons: buildHealthReasons(dimensions) };
}

export function evaluateSessionHealthFromCalls(input: {
  callsAscending: readonly SessionHealthCallSample[];
  disk?: SessionHealthDiskSnapshot;
  humanTurns?: number;
  callCountOverride?: number;
  contextWindowOverride?: number;
}): SessionHealthSummary | undefined {
  const { callsAscending } = input;
  if (callsAscending.length === 0) return undefined;

  let latestSample: SessionHealthCallSample | undefined;
  let latestActiveTokens = 0;
  for (let i = callsAscending.length - 1; i >= 0; i -= 1) {
    const sample = callsAscending[i]!;
    if (!latestSample) latestSample = sample;
    if (!isAgyCheckpointCall(sample.callKey)) {
      const active = computeCallActiveContextTokens(sample);
      if (active > 0) {
        latestSample = sample;
        latestActiveTokens = active;
        break;
      }
    }
  }
  if (latestActiveTokens === 0 && latestSample) {
    latestActiveTokens = computeCallActiveContextTokens(latestSample);
  }

  const contextWindow = inferContextWindowTokens({
    runtime: latestSample?.runtime,
    canonicalModel: latestSample?.canonicalModel,
    rawModel: latestSample?.rawModel,
    contextWindowOverride: input.contextWindowOverride,
  });
  const compaction = detectCompactions(callsAscending, contextWindow);

  return evaluateSessionHealth({
    activeContextTokens: latestActiveTokens,
    contextWindow,
    runtime: latestSample?.runtime,
    rawModel: latestSample?.rawModel,
    canonicalModel: latestSample?.canonicalModel,
    compactionCount: compaction.count,
    postCompactFloorTokens: compaction.postCompactFloorTokens,
    diskBytes: input.disk?.bytes ?? 0,
    storageKind: input.disk?.storageKind ?? 'unknown',
    humanTurns: input.humanTurns,
    callCount: input.callCountOverride ?? callsAscending.length,
  });
}

export function withDiskSnapshot(
  health: SessionHealthSummary,
  disk: SessionHealthDiskSnapshot,
): SessionHealthSummary {
  const prev = health.dimensions.disk;
  if (prev.bytes === disk.bytes && prev.storageKind === disk.storageKind) return health;
  return evaluateSessionHealth({
    activeContextTokens: health.dimensions.activeContext.tokens,
    contextWindow: health.dimensions.activeContext.contextWindow,
    compactionCount: health.dimensions.compaction.count,
    postCompactFloorTokens: health.dimensions.compaction.postCompactFloorTokens,
    diskBytes: disk.bytes,
    storageKind: disk.storageKind,
    humanTurns: health.dimensions.lifecycle.humanTurns,
    callCount: health.dimensions.lifecycle.callCount,
  });
}
