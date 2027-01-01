import { randomUUID } from 'node:crypto';
import {
  isNonNegativeSafeInt,
  isValidWorkspacePermissionDefaultMode,
  type WorkspacePermissionDefaultModeValue,
} from '@ai-pier/core';
import { quoteIdent, validatePostgresSchema } from './postgres-schema.ts';
import type { SqlExecutor } from './types.ts';

export type HubEventBusMessage =
  | { type: 'catalog.changed'; revision: number }
  | { type: 'event.appended'; cursor: number; sessionId?: string; source?: string }
  | {
      type: 'attention.changed';
      scope?: string;
      sessionIds?: string[];
      revision?: number;
      action?: 'dismiss' | 'restore';
    }
  | { type: 'device.status'; deviceId: string; online: boolean; ownerId?: string }
  | {
      type: 'session.read_cursors.updated';
      principalId: string;
      cursors: Record<string, string>;
    }
  | { type: 'session.queue.changed'; sessionId: string; queuedCount: number }
  | {
      type: 'session_group.updated';
      groupId: string;
      activeSessionId: string;
      revision: number;
      authorizedSessionIds: readonly string[];
    }
  | {
      type: 'session_group.deleted';
      groupId: string;
      previousActiveSessionId: string;
      previousMemberSessionIds: readonly string[];
    }
  | {
      type: 'workspace.permission-default.changed';
      revision: number;
      defaultDispatchPermissionMode: WorkspacePermissionDefaultModeValue;
    }
  | { type: 'web_session.revoked'; sessionId: string };

export interface HubEventBusEnvelope {
  readonly originId: string;
  readonly emittedAt: string;
  readonly message: HubEventBusMessage;
}

export type HubEventBusListener = (
  message: HubEventBusMessage,
  envelope: HubEventBusEnvelope,
) => void;

export interface HubEventBus {
  readonly driver: 'memory' | 'postgres' | (string & {});
  readonly instanceId: string;
  init(): Promise<void>;
  publish(message: HubEventBusMessage): Promise<void>;
  subscribe(listener: HubEventBusListener): () => void;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

/** Minimal dedicated PostgreSQL client interface required for `LISTEN` / `NOTIFY`. */
export interface PgListenClientLike extends SqlExecutor {
  on(
    event: 'notification',
    listener: (msg: { channel: string; payload?: string }) => void,
  ): unknown;
  on(event: 'error', listener: (err: Error) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
  removeAllListeners?(event?: string): unknown;
  end?(): Promise<void>;
  release?(err?: Error | boolean): void;
}

/** Optional direct listen hook supported by embedded PostgreSQL executors (e.g. PGlite). */
export interface DirectListenSqlExecutor extends SqlExecutor {
  listen?(
    channel: string,
    callback: (payload: string) => void,
  ): Promise<() => Promise<void> | void>;
}

export interface PostgresHubEventBusOptions {
  /** PostgreSQL schema used to derive the default channel name (validated SQL identifier). */
  schema?: string;
  /** Optional explicit validated PostgreSQL `LISTEN`/`NOTIFY` channel name. */
  channel?: string;
  /** Unique replica/instance identifier used to suppress self-echoed notifications. */
  instanceId?: string;
  /** Executor used to run `SELECT pg_notify($1, $2)` (typically the Hub's shared `PgRunner`). */
  publisher: SqlExecutor;
  /** Factory opening a dedicated PostgreSQL client for `LISTEN` (called on init and reconnect). */
  connectListener?: () => Promise<PgListenClientLike>;
  /** Optional direct listen executor (e.g. embedded PGlite) when no dedicated TCP client is used. */
  directListener?: DirectListenSqlExecutor;
  /** Initial reconnect delay in milliseconds (default 250). */
  reconnectBaseMs?: number;
  /** Maximum reconnect backoff delay in milliseconds (default 10_000). */
  reconnectMaxMs?: number;
  /** Optional observability hook invoked after a successful reconnect + re-LISTEN. */
  onReconnect?: (attempt: number) => void;
  /** Optional observability hook invoked when the dedicated listener connection errors. */
  onError?: (error: Error) => void;
}

export const MAX_PG_NOTIFY_BYTES = 7_900;
/** Safe UTF-8 byte budget per `session.read_cursors.updated` bus frame, leaving headroom below PG's 7,900B NOTIFY cap. */
export const READ_CURSOR_BUS_FRAME_BUDGET_BYTES = 6_500;
const VALID_MESSAGE_TYPES = new Set([
  'catalog.changed',
  'event.appended',
  'attention.changed',
  'device.status',
  'session.read_cursors.updated',
  'session.queue.changed',
  'session_group.updated',
  'session_group.deleted',
  'workspace.permission-default.changed',
  'web_session.revoked',
]);

export interface SplitReadCursorBusMessagesOptions {
  /** Maximum UTF-8 bytes allowed for the serialized `HubEventBusEnvelope` (default `READ_CURSOR_BUS_FRAME_BUDGET_BYTES`). */
  maxFrameBytes?: number;
  /** Origin ID used when estimating envelope overhead (defaults to a 64-byte placeholder). */
  originId?: string;
  /** Optional callback invoked if a single entry alone exceeds `MAX_PG_NOTIFY_BYTES`. */
  onOversizedEntry?: (sessionId: string, byteLength: number) => void;
}

/**
 * Partition a batch of read-cursor updates into ordered `session.read_cursors.updated` frames
 * whose final serialized `HubEventBusEnvelope` UTF-8 byte length strictly fits within `maxFrameBytes`.
 */
export function splitReadCursorBusMessages(
  principalId: string,
  cursors: Readonly<Record<string, string>>,
  options?: SplitReadCursorBusMessagesOptions,
): Array<Extract<HubEventBusMessage, { type: 'session.read_cursors.updated' }>> {
  const entries = Object.entries(cursors);
  if (entries.length === 0) return [];
  const budget = Math.min(
    MAX_PG_NOTIFY_BYTES,
    Math.max(512, Math.trunc(options?.maxFrameBytes ?? READ_CURSOR_BUS_FRAME_BUDGET_BYTES)),
  );
  const originPlaceholder = options?.originId ?? '0'.repeat(64);
  const emittedAtPlaceholder = '2026-01-01T00:00:00.000Z';
  const measureEnvelopeBytes = (batch: Record<string, string>): number =>
    Buffer.byteLength(
      JSON.stringify({
        originId: originPlaceholder,
        emittedAt: emittedAtPlaceholder,
        message: {
          type: 'session.read_cursors.updated',
          principalId,
          cursors: batch,
        },
      }),
      'utf8',
    );

  const frames: Array<Extract<HubEventBusMessage, { type: 'session.read_cursors.updated' }>> = [];
  let current: Record<string, string> = {};
  let currentCount = 0;

  for (const [sessionId, readAt] of entries) {
    current[sessionId] = readAt;
    const bytes = measureEnvelopeBytes(current);
    if (bytes <= budget) {
      currentCount += 1;
      continue;
    }

    delete current[sessionId];
    if (currentCount > 0) {
      frames.push({
        type: 'session.read_cursors.updated',
        principalId,
        cursors: current,
      });
      current = {};
      currentCount = 0;
    }

    const single: Record<string, string> = { [sessionId]: readAt };
    const singleBytes = measureEnvelopeBytes(single);
    if (singleBytes > MAX_PG_NOTIFY_BYTES) {
      options?.onOversizedEntry?.(sessionId, singleBytes);
      continue;
    }
    if (singleBytes <= budget) {
      current = single;
      currentCount = 1;
    } else {
      // Single entry fits under MAX_PG_NOTIFY_BYTES but exceeds the tighter target budget: emit solo.
      frames.push({
        type: 'session.read_cursors.updated',
        principalId,
        cursors: single,
      });
    }
  }

  if (currentCount > 0) {
    frames.push({
      type: 'session.read_cursors.updated',
      principalId,
      cursors: current,
    });
  }

  return frames;
}

export function resolvePostgresEventBusChannel(
  rawSchema?: string,
  explicitChannel?: string,
): string {
  if (explicitChannel !== undefined) {
    return validatePostgresSchema(explicitChannel);
  }
  const schema = validatePostgresSchema(rawSchema);
  if (schema === 'public') return 'pier_hub_events';
  const suffix = schema.slice(0, 63 - 'pier_hub_events_'.length);
  return validatePostgresSchema(`pier_hub_events_${suffix}`);
}

export function parseHubEventBusPayload(raw: string): HubEventBusEnvelope | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') return undefined;
  const rec = parsed as Record<string, unknown>;
  if (typeof rec.originId !== 'string' || !rec.originId) return undefined;
  if (typeof rec.emittedAt !== 'string' || !rec.emittedAt) return undefined;
  const msg = rec.message;
  if (!msg || typeof msg !== 'object') return undefined;
  const msgRec = msg as Record<string, unknown>;
  if (typeof msgRec.type !== 'string' || !VALID_MESSAGE_TYPES.has(msgRec.type)) return undefined;
  if (msgRec.type === 'workspace.permission-default.changed') {
    if (
      !isNonNegativeSafeInt(msgRec.revision) ||
      !isValidWorkspacePermissionDefaultMode(msgRec.defaultDispatchPermissionMode)
    ) {
      return undefined;
    }
  }
  if (msgRec.type === 'web_session.revoked') {
    if (typeof msgRec.sessionId !== 'string' || !msgRec.sessionId.trim()) {
      return undefined;
    }
  }
  if (msgRec.type === 'session_group.updated') {
    if (
      typeof msgRec.groupId !== 'string' ||
      !msgRec.groupId.trim() ||
      typeof msgRec.activeSessionId !== 'string' ||
      !msgRec.activeSessionId.trim() ||
      !isNonNegativeSafeInt(msgRec.revision) ||
      !Array.isArray(msgRec.authorizedSessionIds) ||
      !msgRec.authorizedSessionIds.every((id) => typeof id === 'string' && id.trim().length > 0)
    ) {
      return undefined;
    }
  }
  if (msgRec.type === 'session_group.deleted') {
    if (
      typeof msgRec.groupId !== 'string' ||
      !msgRec.groupId.trim() ||
      typeof msgRec.previousActiveSessionId !== 'string' ||
      !msgRec.previousActiveSessionId.trim() ||
      !Array.isArray(msgRec.previousMemberSessionIds) ||
      !msgRec.previousMemberSessionIds.every((id) => typeof id === 'string' && id.trim().length > 0)
    ) {
      return undefined;
    }
  }
  return {
    originId: rec.originId,
    emittedAt: rec.emittedAt,
    message: msg as HubEventBusMessage,
  };
}

function dispatchToListeners(
  listeners: ReadonlySet<HubEventBusListener>,
  envelope: HubEventBusEnvelope,
): void {
  if (!listeners.size) return;
  for (const listener of [...listeners]) {
    try {
      listener(envelope.message, envelope);
    } catch {
      /* Isolate subscriber errors from event bus delivery. */
    }
  }
}

/**
 * Zero-overhead in-process `HubEventBus` used by default for single-node local SQLite Hubs.
 */
export function createMemoryHubEventBus(options?: { instanceId?: string }): HubEventBus {
  const instanceId = options?.instanceId?.trim() || randomUUID();
  const listeners = new Set<HubEventBusListener>();
  let closed = false;

  return {
    driver: 'memory',
    instanceId,
    async init() {
      if (closed) throw new Error('Cannot initialize MemoryHubEventBus after close()');
    },
    async publish(message) {
      if (closed) return;
      const envelope: HubEventBusEnvelope = {
        originId: instanceId,
        emittedAt: new Date().toISOString(),
        message,
      };
      dispatchToListeners(listeners, envelope);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async ping() {
      return !closed;
    },
    async close() {
      closed = true;
      listeners.clear();
    },
  };
}

/**
 * Cross-instance `HubEventBus` backed by PostgreSQL `LISTEN` / `NOTIFY` with automatic
 * exponential-backoff reconnect, dynamic credential support, and `originId` echo suppression.
 */
export function createPostgresHubEventBus(options: PostgresHubEventBusOptions): HubEventBus {
  const channel = resolvePostgresEventBusChannel(options.schema, options.channel);
  const quotedChannel = quoteIdent(channel);
  const instanceId = options.instanceId?.trim() || randomUUID();
  const reconnectBaseMs = Math.max(10, Math.trunc(options.reconnectBaseMs ?? 250));
  const reconnectMaxMs = Math.max(reconnectBaseMs, Math.trunc(options.reconnectMaxMs ?? 10_000));
  const listeners = new Set<HubEventBusListener>();

  let initialized = false;
  let closed = false;
  let listenerConnected = false;
  let activeClient: PgListenClientLike | undefined;
  let unlistenDirect: (() => Promise<void> | void) | undefined;
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  let reconnectAttempt = 0;

  const handleIncomingPayload = (payload: string | undefined): void => {
    if (closed || !payload) return;
    const envelope = parseHubEventBusPayload(payload);
    if (!envelope) return;
    // Local subscribers were already notified synchronously on publish().
    if (envelope.originId === instanceId) return;
    dispatchToListeners(listeners, envelope);
  };

  const disposeClient = async (client: PgListenClientLike, hadError: boolean): Promise<void> => {
    client.removeAllListeners?.('notification');
    client.removeAllListeners?.('error');
    client.removeAllListeners?.('end');
    // Keep a no-op error listener attached during teardown so an already-closing socket
    // surfaces through the rejected Promise below rather than crashing Node's EventEmitter.
    client.on('error', () => {});
    try {
      if (!hadError) {
        await client.query(`UNLISTEN ${quotedChannel}`);
      }
    } catch {
      // Best-effort UNLISTEN during teardown.
    }
    try {
      if (typeof client.release === 'function') {
        client.release(hadError);
      } else if (typeof client.end === 'function') {
        await client.end();
      }
    } catch {
      // Ignore disconnect errors on already-dropped sockets.
    }
  };

  const scheduleReconnect = (): void => {
    if (closed || !options.connectListener || reconnectTimer !== undefined) return;
    reconnectAttempt += 1;
    const attempt = reconnectAttempt;
    const delayMs = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(attempt - 1, 10));
    reconnectTimer = setTimeout(() => {
      reconnectTimer = undefined;
      if (closed) return;
      void attachListenerClient(true, attempt);
    }, delayMs);
    reconnectTimer.unref?.();
  };

  const attachListenerClient = async (isReconnect: boolean, attempt = 0): Promise<void> => {
    if (closed || !options.connectListener) return;
    let client: PgListenClientLike | undefined;
    try {
      client = await options.connectListener();
      if (closed) {
        await disposeClient(client, false);
        return;
      }
      client.on('notification', (msg) => {
        if (msg.channel === channel) {
          handleIncomingPayload(msg.payload);
        }
      });
      const onDisconnect = (err?: Error) => {
        if (activeClient !== client) return;
        activeClient = undefined;
        listenerConnected = false;
        if (err) {
          options.onError?.(err);
        }
        void disposeClient(client!, Boolean(err));
        if (!closed) {
          scheduleReconnect();
        }
      };
      client.on('error', (err) => onDisconnect(err));
      client.on('end', () => onDisconnect());

      await client.query(`LISTEN ${quotedChannel}`);
      if (closed) {
        await disposeClient(client, false);
        return;
      }
      activeClient = client;
      listenerConnected = true;
      reconnectAttempt = 0;
      if (isReconnect) {
        options.onReconnect?.(attempt);
      }
    } catch (error) {
      if (client) {
        await disposeClient(client, true);
      }
      const err = error instanceof Error ? error : new Error(String(error));
      if (!isReconnect) {
        // Initial startup MUST fail fast — never silently degrade.
        throw err;
      }
      options.onError?.(err);
      if (!closed) {
        scheduleReconnect();
      }
    }
  };

  return {
    driver: 'postgres',
    instanceId,
    async init() {
      if (closed) throw new Error('Cannot initialize PostgresHubEventBus after close()');
      if (initialized) return;
      if (options.connectListener) {
        await attachListenerClient(false);
      } else if (typeof options.directListener?.listen === 'function') {
        unlistenDirect = await options.directListener.listen(channel, (payload) => {
          handleIncomingPayload(payload);
        });
        listenerConnected = true;
      } else {
        // Publisher-only mode when caller injected a minimal SqlExecutor without LISTEN support.
        await options.publisher.query('SELECT 1 AS ok');
        listenerConnected = true;
      }
      initialized = true;
    },
    async publish(message) {
      if (closed) return;
      const emitSingle = async (single: HubEventBusMessage) => {
        const envelope: HubEventBusEnvelope = {
          originId: instanceId,
          emittedAt: new Date().toISOString(),
          message: single,
        };
        const payload = JSON.stringify(envelope);
        const bytes = Buffer.byteLength(payload, 'utf8');
        if (bytes > MAX_PG_NOTIFY_BYTES) {
          throw new Error(
            `HubEventBus payload exceeds PostgreSQL NOTIFY limit (${bytes} > ${MAX_PG_NOTIFY_BYTES} bytes)`,
          );
        }
        dispatchToListeners(listeners, envelope);
        await options.publisher.query('SELECT pg_notify($1, $2)', [channel, payload]);
      };

      if (message.type === 'session.read_cursors.updated') {
        const probeEnvelope: HubEventBusEnvelope = {
          originId: instanceId,
          emittedAt: new Date().toISOString(),
          message,
        };
        if (Buffer.byteLength(JSON.stringify(probeEnvelope), 'utf8') > MAX_PG_NOTIFY_BYTES) {
          const frames = splitReadCursorBusMessages(message.principalId, message.cursors, {
            originId: instanceId,
            onOversizedEntry: (sessionId, byteLength) => {
              options.onError?.(
                new Error(
                  `ReadCursor entry "${sessionId}" exceeds PostgreSQL NOTIFY limit (${byteLength} > ${MAX_PG_NOTIFY_BYTES} bytes)`,
                ),
              );
            },
          });
          for (const frame of frames) {
            await emitSingle(frame);
          }
          return;
        }
      }

      await emitSingle(message);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    async ping() {
      if (closed || !initialized) return false;
      if (options.connectListener && !listenerConnected) return false;
      try {
        const res = await options.publisher.query<{ ok: number }>('SELECT 1 AS ok');
        return res.rows.length > 0;
      } catch {
        return false;
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      listenerConnected = false;
      listeners.clear();
      if (reconnectTimer !== undefined) {
        clearTimeout(reconnectTimer);
        reconnectTimer = undefined;
      }
      const client = activeClient;
      activeClient = undefined;
      if (client) {
        await disposeClient(client, false);
      }
      const unlisten = unlistenDirect;
      unlistenDirect = undefined;
      if (unlisten) {
        try {
          await unlisten();
        } catch {
          // Ignore teardown errors on embedded executors.
        }
      }
    },
  };
}
