import { historyLimits, type Detail, type Message } from '@ai-pier/core';
import type { PierPluginServerHost, SessionHealthSnapshot } from '@ai-pier/core/plugin';

const MAX_FALLBACK_CACHE_ENTRIES = 512;

const COMPACTION_NOTICE_RE = /(上下文已压缩|Codex\s*已压缩上下文|\bcompaction\b)/i;

export interface FallbackSessionStats {
  totalChars: number;
  humanTurns: number;
  compactionCount: number;
  sessionCreatedAt?: string;
  agent?: string;
}

function isCompactionNotice(message: Message): boolean {
  if (message.nativeType && /compact/i.test(message.nativeType)) return true;
  if (
    message.presentation?.kind === 'notice' &&
    (COMPACTION_NOTICE_RE.test(message.presentation.title) ||
      COMPACTION_NOTICE_RE.test(message.text))
  ) {
    return true;
  }
  if (message.role === 'system' && COMPACTION_NOTICE_RE.test(message.text)) {
    return true;
  }
  return false;
}

function earliestValidIso(candidates: readonly (string | undefined)[]): string | undefined {
  let bestIso: string | undefined;
  let bestMs = Number.POSITIVE_INFINITY;
  for (const raw of candidates) {
    const trimmed = raw?.trim();
    if (!trimmed) continue;
    const ms = Date.parse(trimmed);
    if (Number.isNaN(ms)) continue;
    if (ms < bestMs) {
      bestMs = ms;
      bestIso = trimmed;
    }
  }
  return bestIso;
}

export function extractFallbackSessionHealth(detail: Detail): FallbackSessionStats {
  let totalChars = 0;
  let humanTurns = 0;
  let compactionCount = 0;
  const timestamps: Array<string | undefined> = [];

  for (const turn of detail.turns ?? []) {
    if (turn.startedAt) timestamps.push(turn.startedAt);
  }
  for (const message of detail.messages ?? []) {
    if (typeof message.text === 'string') {
      totalChars += message.text.length;
    }
    if (message.role === 'user') {
      humanTurns += 1;
    }
    if (isCompactionNotice(message)) {
      compactionCount += 1;
    }
    if (message.at) timestamps.push(message.at);
  }

  const sessionCreatedAt =
    earliestValidIso(timestamps) ?? earliestValidIso([detail.session.updatedAt]);

  return {
    totalChars,
    humanTurns,
    compactionCount,
    ...(sessionCreatedAt && { sessionCreatedAt }),
    ...(detail.session.agent && { agent: detail.session.agent }),
  };
}

interface CacheEntry {
  updatedAt: string;
  stats: FallbackSessionStats;
}

export class FallbackHealthCollector {
  private readonly cache = new Map<string, CacheEntry>();

  invalidate(sessionId: string): void {
    this.cache.delete(sessionId);
  }

  clear(): void {
    this.cache.clear();
  }

  private setCache(sessionId: string, updatedAt: string, stats: FallbackSessionStats): void {
    if (!updatedAt) return;
    if (this.cache.has(sessionId)) {
      this.cache.delete(sessionId);
    } else if (this.cache.size >= MAX_FALLBACK_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(sessionId, { updatedAt, stats });
  }

  async collect(
    host: PierPluginServerHost,
    sessionId: string,
    nowMs: number,
    knownUpdatedAt?: string,
    opts?: {
      providerHealth?: SessionHealthSnapshot | undefined;
      hasProviderHealth?: boolean;
      requireVolumeOrCreatedAt?: boolean;
    },
  ): Promise<SessionHealthSnapshot | undefined> {
    const providerHealth = opts?.hasProviderHealth
      ? opts.providerHealth
      : await host.readSessionHealth?.(sessionId);
    const requireVolumeOrCreatedAt = opts?.requireVolumeOrCreatedAt === true;
    const hasDefaultUsageSignals = Boolean(
      providerHealth &&
      providerHealth.compactionCount !== undefined &&
      (providerHealth.humanTurns !== undefined || providerHealth.callCount !== undefined),
    );
    const needsFallback =
      !providerHealth ||
      !hasDefaultUsageSignals ||
      (requireVolumeOrCreatedAt &&
        (providerHealth.humanTurns === undefined ||
          providerHealth.totalChars === undefined ||
          !providerHealth.sessionCreatedAt));

    if (!needsFallback || typeof host.readSession !== 'function') {
      return providerHealth;
    }

    let stats: FallbackSessionStats | undefined;
    if (knownUpdatedAt) {
      const cached = this.cache.get(sessionId);
      if (cached && cached.updatedAt === knownUpdatedAt) {
        stats = cached.stats;
      }
    }

    if (!stats) {
      try {
        // One bounded page. With history.before, counts are lower bounds and
        // the earliest visible timestamp may be later than session creation.
        const detail = await host.readSession(sessionId, historyLimits.maxTurns);
        stats = extractFallbackSessionHealth(detail);
        const cacheUpdatedAt = detail.session.updatedAt || knownUpdatedAt || '';
        this.setCache(sessionId, cacheUpdatedAt, stats);
      } catch {
        return providerHealth;
      }
    }

    if (!providerHealth) {
      return {
        sessionId,
        level: 'healthy',
        totalChars: stats.totalChars,
        humanTurns: stats.humanTurns,
        compactionCount: stats.compactionCount,
        ...(stats.sessionCreatedAt && { sessionCreatedAt: stats.sessionCreatedAt }),
        ...(stats.agent && { agent: stats.agent }),
        observedAt: new Date(nowMs).toISOString(),
        reasons: [],
      };
    }

    const mergedCreatedAt = earliestValidIso([
      providerHealth.sessionCreatedAt,
      stats.sessionCreatedAt,
    ]);

    return {
      ...providerHealth,
      totalChars: providerHealth.totalChars ?? stats.totalChars,
      humanTurns: providerHealth.humanTurns ?? stats.humanTurns,
      compactionCount: providerHealth.compactionCount ?? stats.compactionCount,
      ...(mergedCreatedAt && { sessionCreatedAt: mergedCreatedAt }),
      ...(!providerHealth.agent && stats.agent && { agent: stats.agent }),
    };
  }
}
