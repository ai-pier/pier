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
  type QuotaChannelEventPayload,
} from '@ai-pier/core';
import type { CoreBusEventType, EventStorage } from './storage/event-types.ts';

export const DEFAULT_QUOTA_EXHAUSTION_TTL_MS = 15 * 60 * 1000;
export const MAX_QUOTA_EXHAUSTION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface RecordChannelExhaustionInput {
  agent: Agent;
  providerId?: string;
  modelGroup?: string;
  resetsAt?: string;
  code?: string;
  detail?: string;
  observedAt?: string;
  nowMs?: number;
}

export interface QuotaChannelTransitionEvent {
  type: CoreBusEventType;
  payload: QuotaChannelEventPayload;
}

export type QuotaChannelTransitionListener = (event: QuotaChannelTransitionEvent) => void;

export interface QuotaExhaustionStoreOptions {
  clock?: () => number;
  defaultTtlMs?: number;
  onTransition?: QuotaChannelTransitionListener;
}

interface StoredExhaustionRow {
  agent: string;
  provider_id: string;
  model_group: string | null;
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

function normalizeModelGroup(modelGroup?: string): string | undefined {
  const trimmed = modelGroup?.trim().slice(0, 64);
  return trimmed || undefined;
}

function rowToExhaustion(row: StoredExhaustionRow): ChannelQuotaExhaustion {
  return {
    agent: row.agent,
    providerId: row.provider_id,
    ...(row.model_group ? { modelGroup: row.model_group } : {}),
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
  private readonly listeners = new Set<QuotaChannelTransitionListener>();
  private closed = false;

  constructor(directory: string, options: QuotaExhaustionStoreOptions = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const file = join(directory, 'quota-exhaustion.sqlite');
    this.db = new DatabaseSync(file);
    chmodSync(file, 0o600);
    this.now = options.clock ?? Date.now;
    this.defaultTtlMs = options.defaultTtlMs ?? DEFAULT_QUOTA_EXHAUSTION_TTL_MS;
    if (options.onTransition) this.listeners.add(options.onTransition);
    if (!Number.isSafeInteger(this.defaultTtlMs) || this.defaultTtlMs <= 0) {
      throw new Error('Invalid quota exhaustion TTL');
    }
    this.db.exec(`PRAGMA busy_timeout=5000;
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS channel_quota_exhaustions (
        agent TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_group TEXT,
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
    const columns = this.db.prepare('PRAGMA table_info(channel_quota_exhaustions)').all() as Array<{
      name: string;
    }>;
    if (!columns.some((col) => col.name === 'model_group')) {
      this.db.exec('ALTER TABLE channel_quota_exhaustions ADD COLUMN model_group TEXT');
    }
  }

  subscribe(listener: QuotaChannelTransitionListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emitTransition(event: QuotaChannelTransitionEvent): void {
    if (this.listeners.size === 0) return;
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch (err) {
        console.warn(
          '[ai-pier] quota transition listener failed:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  record(input: RecordChannelExhaustionInput): ChannelQuotaExhaustion | undefined {
    if (this.closed) return undefined;
    const nowMs = input.nowMs ?? this.now();
    const providerId = normalizeProvider(input.providerId);
    const modelGroup = normalizeModelGroup(input.modelGroup);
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

    const existing = this.db
      .prepare('SELECT * FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
      .get(input.agent, providerId) as StoredExhaustionRow | undefined;

    this.db
      .prepare(
        `INSERT INTO channel_quota_exhaustions
          (agent, provider_id, model_group, observed_at, expires_at, expires_at_ms, resets_at, code, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(agent, provider_id) DO UPDATE SET
          model_group = excluded.model_group,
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
        modelGroup ?? null,
        observedAt,
        expiresAt,
        expiresAtMs,
        resetsAt ?? null,
        code ?? null,
        detail ?? null,
      );

    const changed =
      !existing ||
      existing.expires_at_ms <= nowMs ||
      existing.observed_at !== observedAt ||
      (existing.resets_at ?? undefined) !== resetsAt ||
      (existing.code ?? undefined) !== code ||
      (existing.model_group ?? undefined) !== modelGroup;
    if (changed) {
      this.emitTransition({
        type: 'quota.channel_exhausted',
        payload: {
          agent: input.agent,
          provider: providerId,
          ...(modelGroup && { modelGroup }),
          reason: code ?? 'quota_exhausted',
          ...(resetsAt && { resetsAt }),
          observedAt,
        },
      });
    }

    return {
      agent: input.agent,
      providerId,
      ...(modelGroup && { modelGroup }),
      observedAt,
      expiresAt,
      ...(resetsAt && { resetsAt }),
      ...(code && { code }),
      ...(detail && { detail }),
    };
  }

  clear(agent: Agent, providerId?: string, reason = 'cleared', nowMs?: number): boolean {
    if (this.closed) return false;
    const normalized = normalizeProvider(providerId);
    const existing = this.db
      .prepare('SELECT * FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
      .get(agent, normalized) as StoredExhaustionRow | undefined;
    if (!existing) return false;
    const result = this.db
      .prepare('DELETE FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
      .run(agent, normalized);
    if (Number(result.changes) <= 0) return false;
    const now = nowMs ?? this.now();
    this.emitTransition({
      type: 'quota.channel_recovered',
      payload: {
        agent,
        provider: normalized,
        ...(existing.model_group && { modelGroup: existing.model_group }),
        reason,
        ...(existing.resets_at && { resetsAt: existing.resets_at }),
        observedAt: new Date(now).toISOString(),
      },
    });
    return true;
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
      const deleted = this.db
        .prepare('DELETE FROM channel_quota_exhaustions WHERE agent = ? AND provider_id = ?')
        .run(agent, normalized);
      if (Number(deleted.changes) > 0) {
        this.emitTransition({
          type: 'quota.channel_recovered',
          payload: {
            agent: row.agent,
            provider: row.provider_id,
            ...(row.model_group && { modelGroup: row.model_group }),
            reason: 'expired',
            ...(row.resets_at && { resetsAt: row.resets_at }),
            observedAt: new Date(now).toISOString(),
          },
        });
      }
      return undefined;
    }
    return rowToExhaustion(row);
  }

  listActive(nowMs?: number): ChannelQuotaExhaustion[] {
    if (this.closed) return [];
    const now = nowMs ?? this.now();
    const expiredRows =
      this.listeners.size > 0
        ? (this.db
            .prepare('SELECT * FROM channel_quota_exhaustions WHERE expires_at_ms <= ?')
            .all(now) as unknown as StoredExhaustionRow[])
        : [];
    const deleted = this.db
      .prepare('DELETE FROM channel_quota_exhaustions WHERE expires_at_ms <= ?')
      .run(now);
    if (Number(deleted.changes) > 0 && expiredRows.length > 0) {
      const observedAt = new Date(now).toISOString();
      for (const row of expiredRows) {
        this.emitTransition({
          type: 'quota.channel_recovered',
          payload: {
            agent: row.agent,
            provider: row.provider_id,
            ...(row.model_group && { modelGroup: row.model_group }),
            reason: 'expired',
            ...(row.resets_at && { resetsAt: row.resets_at }),
            observedAt,
          },
        });
      }
    }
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
      this.clear(detail.session.agent, providerId, 'turn_succeeded');
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.listeners.clear();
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
        exhaustions.clear(event.agent, providerId, 'turn_succeeded');
      }
    }
  });
}

export function createServerQuotaExhaustions(options: {
  directory: string;
  events: EventStorage;
  quotaBindings: () => readonly QuotaBinding[];
  override?: QuotaExhaustionStore;
  onPublishError?: (type: CoreBusEventType, error: unknown) => void;
}): { store: QuotaExhaustionStore; ownsStore: boolean; unsubscribe: () => void } {
  const ownsStore = !options.override;
  const store = options.override ?? new QuotaExhaustionStore(options.directory);
  const unsubscribeTransitions = store.subscribe((transition) => {
    if (typeof options.events.publishCoreEvent !== 'function') return;
    void options.events
      .publishCoreEvent({
        type: transition.type,
        agent: transition.payload.agent,
        resourceId: `${transition.payload.agent}:${transition.payload.provider}`,
        payload: { ...transition.payload },
      })
      .catch((error) => {
        options.onPublishError?.(transition.type, error);
      });
  });
  const unsubscribeEvents = bindQuotaExhaustionObserver({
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
  return {
    store,
    ownsStore,
    unsubscribe: () => {
      unsubscribeTransitions();
      unsubscribeEvents();
    },
  };
}
