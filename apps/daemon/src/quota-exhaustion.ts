import { chmodSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  nativeProviderId,
  sanitizeFailureDetail,
  type Agent,
  type ChannelQuotaExhaustion,
  type Detail,
  type PierEvent,
  type QuotaBinding,
} from '@ai-pier/core';
import type { EventStorage } from './storage/event-types.ts';

export const DEFAULT_QUOTA_EXHAUSTION_TTL_MS = 15 * 60 * 1000;
export const MAX_QUOTA_EXHAUSTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecordChannelExhaustionInput {
  agent: Agent;
  providerId?: string;
  resetsAt?: string;
  code?: string;
  detail?: string;
  observedAt?: string;
  nowMs?: number;
}

export interface QuotaExhaustionStoreOptions {
  clock?: () => number;
  defaultTtlMs?: number;
}

interface StoredExhaustionRow {
  agent: string;
  provider_id: string;
  observed_at: string;
  expires_at: string;
  expires_at_ms: number;
  resets_at: string | null;
  code: string | null;
  detail: string | null;
}

function normalizeProvider(providerId?: string): string {
  const trimmed = providerId?.trim();
  return trimmed || nativeProviderId;
}

function rowToExhaustion(row: StoredExhaustionRow): ChannelQuotaExhaustion {
  return {
    agent: row.agent,
    providerId: row.provider_id,
    observedAt: row.observed_at,
    expiresAt: row.expires_at,
    ...(row.resets_at ? { resetsAt: row.resets_at } : {}),
    ...(row.code ? { code: row.code } : {}),
    ...(row.detail ? { detail: row.detail } : {}),
  };
}

/**
 * Persisted channel-level quota exhaustion cooldown store.
 * Records `(agent, providerId)` exhaustion observed from real failed turns,
 * expires automatically when `resetsAt` or the bounded fallback window elapses,
 * and clears immediately upon a successful turn on the same channel.
 */
export class QuotaExhaustionStore {
  private readonly db: DatabaseSync;
  private readonly now: () => number;
  private readonly defaultTtlMs: number;
  private closed = false;

  constructor(directory: string, options: QuotaExhaustionStoreOptions = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'quota-exhaustion.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.now = options.clock ?? Date.now;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_QUOTA_EXHAUSTION_TTL_MS;
    if (!Number.isSafeInteger(this.defaultTtlMs) || this.defaultTtlMs <= 0) {
      throw new Error('Invalid quota exhaustion TTL');
    }
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS channel_quota_exhaustions (
        agent TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        observed_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        resets_at TEXT,
        code TEXT,
        detail TEXT,
        PRIMARY KEY (agent, provider_id)
      );
      CREATE INDEX IF NOT EXISTS idx_channel_quota_exhaustions_exp
        ON channel_quota_exhaustions(expires_at_ms);`);
  }

  record(input: RecordChannelExhaustionInput): ChannelQuotaExhaustion | undefined {
    if (this.closed) return undefined;
    const nowMs = input.nowMs ?? this.now();
    const providerId = normalizeProvider(input.providerId);
    const observedAt =
      input.observedAt && Number.isFinite(Date.parse(input.observedAt))
        ? new Date(Date.parse(input.observedAt)).toISOString()
        : new Date(nowMs).toISOString();

    let resetsAt: string | undefined;
    let expiresAtMs = nowMs + this.defaultTtlMs;
    if (input.resetsAt) {
      const parsedReset = Date.parse(input.resetsAt);
      if (Number.isFinite(parsedReset) && parsedReset > nowMs) {
        resetsAt = new Date(parsedReset).toISOString();
        expiresAtMs = Math.min(parsedReset, nowMs + MAX_QUOTA_EXHAUSTION_TTL_MS);
      }
    }
    const expiresAt = new Date(expiresAtMs).toISOString();
    const code = input.code?.trim().slice(0, 64) || undefined;
    const detail = input.detail ? sanitizeFailureDetail(input.detail, 240) || undefined : undefined;

    this.db
      .prepare(
        `INSERT INTO channel_quota_exhaustions
          (agent, provider_id, observed_at, expires_at, expires_at_ms, resets_at, code, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent, provider_id) DO UPDATE SET
          observed_at = excluded.observed_at,
          expires_at = excluded.expires_at,
          expires_at_ms = excluded.expires_at_ms,
          resets_at = excluded.resets_at,
          code = excluded.code,
          detail = excluded.detail`,
      )
      .run(
        input.agent,
        providerId,
        observedAt,
        expiresAt,
        expiresAtMs,
        resetsAt ?? null,
        code ?? null,
        detail ?? null,
      );

    return {
      agent: input.agent,
      providerId,
      observedAt,
      expiresAt,
      ...(resetsAt && { resetsAt }),
      ...(code && { code }),
      ...(detail && { detail }),
    };
  }

  clear(agent: Agent, providerId?: string): boolean {
    if (this.closed) return false;
    const result = this.db
      .prepare('DELETE FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
      .run(agent, normalizeProvider(providerId));
    return Number(result.changes) > 0;
  }

  getActive(agent: Agent, providerId?: string, nowMs?: number): ChannelQuotaExhaustion | undefined {
    if (this.closed) return undefined;
    const now = nowMs ?? this.now();
    const normalized = normalizeProvider(providerId);
    const row = this.db
      .prepare('SELECT * FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
      .get(agent, normalized) as StoredExhaustionRow | undefined;
    if (!row) return undefined;
    if (row.expires_at_ms <= now) {
      this.db
        .prepare('DELETE FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
        .run(agent, normalized);
      return undefined;
    }
    return rowToExhaustion(row);
  }

  listActive(nowMs?: number): ChannelQuotaExhaustion[] {
    if (this.closed) return [];
    const now = nowMs ?? this.now();
    this.db.prepare('DELETE FROM channel_quota_exhaustions WHERE expires_at_ms <= ?').run(now);
    const rows = this.db
      .prepare('SELECT * FROM channel_quota_exhaustions ORDER BY agent ASC, provider_id ASC')
      .all() as unknown as StoredExhaustionRow[];
    return rows.map(rowToExhaustion);
  }

  observeDetail(detail: Detail): void {
    if (this.closed || detail.session.device) return;
    const providerId =
      detail.lastFailure?.providerId ??
      detail.provider ??
      detail.session.provider ??
      detail.replySelection?.provider ??
      nativeProviderId;
    if (detail.lastFailure?.kind === 'quota_exhausted') {
      this.record({
        agent: detail.lastFailure.agent ?? detail.session.agent,
        providerId,
        resetsAt: detail.lastFailure.resetsAt,
        code: detail.lastFailure.code,
        detail: detail.lastFailure.detail,
        observedAt: detail.lastFailure.observedAt,
      });
      return;
    }
    const latestTurn = detail.turns?.at(-1);
    if (
      detail.session.activity.state === 'idle' &&
      (!latestTurn || latestTurn.status === 'completed')
    ) {
      this.clear(detail.session.agent, providerId);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

const MAX_TRACKED_EXHAUSTED_SESSIONS = 2048;

export function bindQuotaExhaustionObserver(options: {
  events: EventStorage;
  exhaustions: QuotaExhaustionStore;
  resolveSessionProvider: (sessionId: string) => string | undefined;
}): () => void {
  const { events, exhaustions, resolveSessionProvider } = options;
  const sessionExhaustedProviders = new Map<string, string>();
  return events.subscribe(({ event }: { event: PierEvent }) => {
    if (event.source === 'plugin' || event.sessionId.startsWith('device.')) return;
    const failure = event.lastFailure;
    if (failure?.kind === 'quota_exhausted') {
      const providerId =
        failure.providerId ?? resolveSessionProvider(event.sessionId) ?? nativeProviderId;
      exhaustions.record({
        agent: failure.agent ?? event.agent,
        providerId,
        resetsAt: failure.resetsAt,
        code: failure.code,
        detail: failure.detail,
        observedAt: failure.observedAt ?? event.observedAt,
      });
      if (sessionExhaustedProviders.size >= MAX_TRACKED_EXHAUSTED_SESSIONS) {
        const oldest = sessionExhaustedProviders.keys().next().value;
        if (oldest !== undefined) sessionExhaustedProviders.delete(oldest);
      }
      sessionExhaustedProviders.set(event.sessionId, normalizeProvider(providerId));
      return;
    }
    if (
      event.type === 'turn.completed' ||
      (event.type === 'session.activity' &&
        event.activity?.state === 'idle' &&
        event.previousState === 'running')
    ) {
      const candidates = new Set<string>([
        normalizeProvider(resolveSessionProvider(event.sessionId)),
      ]);
      const payloadProvider =
        typeof event.payload?.providerId === 'string' ? event.payload.providerId.trim() : undefined;
      if (payloadProvider) candidates.add(normalizeProvider(payloadProvider));
      const rememberedProvider = sessionExhaustedProviders.get(event.sessionId);
      if (rememberedProvider) {
        candidates.add(rememberedProvider);
        sessionExhaustedProviders.delete(event.sessionId);
      }
      for (const providerId of candidates) {
        exhaustions.clear(event.agent, providerId);
      }
    }
  });
}

export function createServerQuotaExhaustions(options: {
  directory: string;
  events: EventStorage;
  quotaBindings: () => readonly QuotaBinding[];
  override?: QuotaExhaustionStore;
}): { store: QuotaExhaustionStore; ownsStore: boolean; unsubscribe: () => void } {
  const ownsStore = !options.override;
  const store = options.override ?? new QuotaExhaustionStore(options.directory);
  const unsubscribe = bindQuotaExhaustionObserver({
    events: options.events,
    exhaustions: store,
    resolveSessionProvider: (sessionId) => {
      const dot = sessionId.lastIndexOf('.');
      if (dot <= 0) return undefined;
      return options
        .quotaBindings()
        .find((b) => b.sourceBindingId === sessionId.slice(0, dot))
        ?.assignedProvider(sessionId.slice(dot + 1));
    },
  });
  return { store, ownsStore, unsubscribe };
}
