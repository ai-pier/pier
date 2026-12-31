import { z } from 'zod';
import type { PierEvent } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import { cronLimits } from './model.ts';
import type { CronStoreLike, ReboundCronJob } from './store-types.ts';

export const MATTERS_HANDOVER_PLUGIN_ID = 'matters';
export const MATTERS_HANDOVER_EVENT_TYPE = 'plugin.matters.matter.coordinator_handed_over';
const HANDOVER_EVENT_SUFFIX = '.matter.coordinator_handed_over';
const HANDOVER_UNPREFIXED_TYPE = 'matter.coordinator_handed_over';
const MAX_SEEN_EVENT_IDS = 256;

const sessionIdSchema = z.string().trim().min(1).max(cronLimits.maxSessionIdChars);

export const coordinatorHandoverPayloadSchema = z
  .object({
    matterId: z.string().trim().min(1).max(128),
    toSessionId: sessionIdSchema,
    demotedCoordinatorIds: z.array(sessionIdSchema).min(1).max(64),
  })
  .refine((data) => !data.demotedCoordinatorIds.includes(data.toSessionId), {
    message: 'toSessionId must not appear in demotedCoordinatorIds',
  });

export type CoordinatorHandoverPayload = z.infer<typeof coordinatorHandoverPayloadSchema>;

export interface ParsedHandoverEvent {
  matterId: string;
  toSessionId: string;
  demotedCoordinatorIds: string[];
  ownerId: string | null;
  eventId?: string;
}

export type HandoverEventParseResult =
  | { kind: 'ignore' }
  | { kind: 'rejected'; reason: 'untrusted_source' | 'invalid_payload' }
  | { kind: 'accepted'; data: ParsedHandoverEvent };

function looksLikeHandoverEvent(type: string): boolean {
  return (
    type === MATTERS_HANDOVER_EVENT_TYPE ||
    type === HANDOVER_UNPREFIXED_TYPE ||
    type.endsWith(HANDOVER_EVENT_SUFFIX)
  );
}

/**
 * Strictly validate an incoming plugin event before any cron job mutation.
 * Only events originating from the `matters` plugin with the exact
 * `plugin.matters.matter.coordinator_handed_over` type and a valid payload pass.
 */
export function parseCoordinatorHandoverEvent(event: PierEvent): HandoverEventParseResult {
  const type = typeof event.type === 'string' ? event.type : '';
  if (!looksLikeHandoverEvent(type)) {
    return { kind: 'ignore' };
  }

  if (
    event.source !== 'plugin' ||
    event.pluginId !== MATTERS_HANDOVER_PLUGIN_ID ||
    type !== MATTERS_HANDOVER_EVENT_TYPE
  ) {
    return { kind: 'rejected', reason: 'untrusted_source' };
  }

  const parsed = coordinatorHandoverPayloadSchema.safeParse(event.payload);
  if (!parsed.success) {
    return { kind: 'rejected', reason: 'invalid_payload' };
  }

  if (
    (event.resourceId !== undefined && event.resourceId.trim() !== parsed.data.matterId) ||
    (event.sessionId !== undefined && event.sessionId.trim() !== parsed.data.toSessionId)
  ) {
    return { kind: 'rejected', reason: 'invalid_payload' };
  }

  const dedupedDemoted = [...new Set(parsed.data.demotedCoordinatorIds)];
  const ownerId =
    typeof event.ownerId === 'string' && event.ownerId.trim().length > 0
      ? event.ownerId.trim()
      : null;

  return {
    kind: 'accepted',
    data: {
      matterId: parsed.data.matterId,
      toSessionId: parsed.data.toSessionId,
      demotedCoordinatorIds: dedupedDemoted,
      ownerId,
      ...(typeof event.eventId === 'string' && event.eventId.trim()
        ? { eventId: event.eventId.trim() }
        : {}),
    },
  };
}

export interface CronHandoverRebindHandle {
  handleEvent(event: PierEvent): Promise<ReboundCronJob[]>;
  waitForIdle(): Promise<void>;
  close(): Promise<void>;
}

export interface RegisterCronHandoverRebindOptions {
  store: CronStoreLike;
  host: PierPluginServerHost;
  now?: () => number;
  onRebound?: (rebound: readonly ReboundCronJob[]) => void | Promise<void>;
}

export function registerCronHandoverRebind(
  options: RegisterCronHandoverRebindOptions,
): CronHandoverRebindHandle {
  const { store, host, onRebound } = options;
  const now = options.now ?? (() => Date.now());
  const seenEventIds = new Set<string>();
  let closed = false;
  let closePromise: Promise<void> | undefined;
  let queue: Promise<void> = Promise.resolve();
  let unsubscribe: (() => void) | undefined;

  const rememberEventId = (eventId: string): boolean => {
    if (seenEventIds.has(eventId)) return false;
    seenEventIds.add(eventId);
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
    return true;
  };

  const processEvent = async (event: PierEvent): Promise<ReboundCronJob[]> => {
    if (closed || store.isClosed()) return [];

    const result = parseCoordinatorHandoverEvent(event);
    if (result.kind === 'ignore') return [];
    if (result.kind === 'rejected') {
      host.log('warn', 'pier.cron.handover_event_rejected', {
        reason: result.reason,
        pluginId: event.pluginId ?? 'unknown',
        eventType: event.type,
      });
      return [];
    }

    const { data } = result;
    if (data.eventId && !rememberEventId(data.eventId)) {
      return [];
    }

    const rebound = await store.rebindEnabledJobsForSessions({
      fromSessionIds: data.demotedCoordinatorIds,
      toSessionId: data.toSessionId,
      ownerId: data.ownerId,
      nowIso: new Date(now()).toISOString(),
    });

    for (const item of rebound) {
      host.log('info', 'pier.cron.handover_rebound', {
        jobId: item.jobId,
        matterId: data.matterId,
        fromSessionId: item.fromSessionId,
        toSessionId: item.toSessionId,
      });
    }

    if (rebound.length > 0 && !closed && !store.isClosed()) {
      await onRebound?.(rebound);
    }

    return rebound;
  };

  const handleEvent = (event: PierEvent): Promise<ReboundCronJob[]> => {
    if (closed || store.isClosed()) return Promise.resolve([]);
    let out: ReboundCronJob[] = [];
    const next = queue.then(async () => {
      try {
        out = await processEvent(event);
      } catch (err) {
        host.log('warn', 'pier.cron.handover_rebind_failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    queue = next;
    return next.then(() => out);
  };

  if (typeof host.onPluginEvent === 'function') {
    unsubscribe = host.onPluginEvent((event) => {
      if (closed) return;
      void handleEvent(event);
    });
  }

  host.registerSessionSuccessionVerifier?.(async ({ fromSessionId }) => {
    if (closed || store.isClosed()) return [];
    await queue;
    const remaining = await store.listJobs({ enabled: true, sessionId: fromSessionId });
    return [
      {
        name: 'cron_enabled_jobs_rebound',
        ok: remaining.length === 0,
        remainingCount: remaining.length,
        ...(remaining.length > 0 && {
          detail: `remaining enabled cron jobs on retired session: ${remaining.map((j) => j.id).join(',')}`,
        }),
      },
    ];
  });

  return {
    handleEvent,
    async waitForIdle() {
      await queue;
    },
    close() {
      if (!closePromise) {
        closed = true;
        const unsub = unsubscribe;
        unsubscribe = undefined;
        try {
          unsub?.();
        } catch {
          host.log('warn', 'pier.cron.handover_unsubscribe_failed', {});
        }
        closePromise = queue.then(() => {
          seenEventIds.clear();
        });
      }
      return closePromise;
    },
  };
}
