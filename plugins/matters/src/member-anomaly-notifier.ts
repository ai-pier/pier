import { randomUUID } from 'node:crypto';
import {
  PierError,
  type Activity,
  type PierEvent,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { isSupervisorBusy } from './child-round.ts';
import { formatCallbackFailureFields, formatDelegationFailureSummary } from './failure-format.ts';
import type { MattersStoreLike } from './store-types.ts';

export const DEFAULT_MEMBER_ANOMALY_DEBOUNCE_MS = 10_000;
const MAX_DEDUPE_ENTRIES = 2048;
const MAX_DEFERRED_PER_SUPERVISOR = 64;

export type MemberAnomalyKind = 'member_failed' | 'member_interrupted';

export interface MemberAnomalyEnvelopeInput {
  eventKind: MemberAnomalyKind;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle: string;
  digest: string;
  lastFailure?: SessionTurnFailure;
  coalescedCount?: number;
}

export interface MemberAnomalyNotifierOptions {
  debounceMs?: number;
  maxDedupeEntries?: number;
  getActivity(sessionId: string): Activity | undefined;
  getCachedFailure?(sessionId: string): SessionTurnFailure | undefined;
  stopped(): boolean;
}

interface PendingMemberAnomaly {
  matterId: string;
  sessionId: string;
  eventKind: MemberAnomalyKind;
  turnId?: string;
  requestId?: string;
  lastFailure?: SessionTurnFailure;
  observedAt: string;
  coalescedCount: number;
}

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/**
 * Format a compact single-line `<pier-matter-events>` notification for an unmanaged active
 * matter member that failed or was manually interrupted.
 */
export function formatMemberAnomalyEnvelope(input: MemberAnomalyEnvelopeInput): string {
  const parts = [
    `- event=${input.eventKind}`,
    `child=${cleanInline(input.sessionTitle, 80)}`,
    `sessionId=${input.sessionId}`,
    `matter=${cleanInline(input.matterTitle, 60)}`,
    `matterId=${input.matterId}`,
    `digest=${JSON.stringify(cleanInline(input.digest, 240))}`,
  ];
  if (input.lastFailure) {
    parts.push(...formatCallbackFailureFields(input.lastFailure));
  }
  if (input.coalescedCount && input.coalescedCount > 1) {
    parts.push(`coalesced=${input.coalescedCount}`);
  }
  const hint =
    input.eventKind === 'member_failed'
      ? '成员异常：非托管活跃成员执行失败，可排查原因或标记为 done/archived 收尾。'
      : '人工中断：非托管活跃成员已被人工中断；仅感知状态，可按需静默留存或与用户确认暂停原因及关联会话处理，绝不自动重启该子会话。';
  return `<pier-matter-events>\n${parts.join(' | ')}\n</pier-matter-events>\n\n${hint}`;
}

/**
 * Lightweight, strictly guarded notifier for unmanaged active matter members (`role === 'member'`,
 * `workState === 'active'`, `focused !== false`, no open delegation in that matter) experiencing
 * live `turn.failed` or `turn.interrupted` native runtime events.
 *
 * Guarantees:
 * - Zero cold-start replay: only invoked on live `engine.handleEvent`, never `handleTerminalReplayEvent`.
 * - Strict `(matterId, sessionId)` isolation across multi-matter bindings.
 * - Strict mutual exclusion with open delegations (`onlyOpen: true`).
 * - Per-`(matterId, sessionId)` debounce coalescing + bounded LRU `(matterId, sessionId, kind, turnId)` dedupe.
 * - Zero leaked timers or late sends after `close()`.
 */
export class MemberAnomalyNotifier {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: MemberAnomalyNotifierOptions;
  private readonly debounceMs: number;
  private readonly maxDedupeEntries: number;
  private readonly pending = new Map<string, PendingMemberAnomaly>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly deferredBySupervisor = new Map<string, Map<string, PendingMemberAnomaly>>();
  private readonly seenKeys = new Map<string, true>();
  private closed = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options: MemberAnomalyNotifierOptions,
  ) {
    this.store = store;
    this.host = host;
    this.options = options;
    this.debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_MEMBER_ANOMALY_DEBOUNCE_MS);
    this.maxDedupeEntries = Math.max(16, options.maxDedupeEntries ?? MAX_DEDUPE_ENTRIES);
  }

  hasPendingTimers(): boolean {
    return this.timers.size > 0;
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers.values()) {
      clearTimeout(timer);
    }
    this.timers.clear();
    this.pending.clear();
    this.deferredBySupervisor.clear();
    this.seenKeys.clear();
  }

  private isStopped(): boolean {
    return this.closed || this.options.stopped();
  }

  private rememberDedupeKey(key: string): boolean {
    if (this.seenKeys.has(key)) {
      this.seenKeys.delete(key);
      this.seenKeys.set(key, true);
      return false;
    }
    if (this.seenKeys.size >= this.maxDedupeEntries) {
      const oldest = this.seenKeys.keys().next().value;
      if (oldest !== undefined) this.seenKeys.delete(oldest);
    }
    this.seenKeys.set(key, true);
    return true;
  }

  private async resolveActiveCoordinator(
    matterId: string,
    excludeSessionId: string,
  ): Promise<string | undefined> {
    const bindings = await this.store.listBindings(matterId);
    const coordinator = bindings.find(
      (b) =>
        b.role === 'coordinator' &&
        b.workState === 'active' &&
        !b.handedOverTo &&
        b.sessionId !== excludeSessionId,
    );
    return coordinator?.sessionId;
  }

  async observe(event: PierEvent): Promise<void> {
    if (this.isStopped()) return;
    if (event.type !== 'turn.failed' && event.type !== 'turn.interrupted') return;
    const sessionId = event.sessionId;
    if (!sessionId) return;

    const eventKind: MemberAnomalyKind =
      event.type === 'turn.failed' ? 'member_failed' : 'member_interrupted';
    const bindings = await this.store.sessionBindings(sessionId);
    if (this.isStopped() || bindings.length === 0) return;

    for (const binding of bindings) {
      if (this.isStopped()) return;
      if (
        binding.role !== 'member' ||
        binding.workState !== 'active' ||
        binding.focused === false
      ) {
        continue;
      }
      const matter = await this.store.getMatter(binding.matterId);
      if (this.isStopped()) return;
      if (!matter || matter.status !== 'active' || !matter.policy.autoWakeSupervisors) {
        continue;
      }
      // Strict mutual exclusion with managed delegation callbacks in this exact (matterId, sessionId).
      const openDelegations = await this.store.listDelegations({
        matterId: binding.matterId,
        childSessionId: sessionId,
        onlyOpen: true,
      });
      if (this.isStopped() || openDelegations.length > 0) {
        continue;
      }
      const coordinatorId = await this.resolveActiveCoordinator(binding.matterId, sessionId);
      if (this.isStopped()) return;
      if (!coordinatorId) {
        this.host.log('debug', 'pier.matters.member_anomaly_no_coordinator', {
          matterId: binding.matterId,
          sessionId,
          eventKind,
        });
        continue;
      }

      const dedupeToken = event.turnId ?? event.requestId;
      if (dedupeToken) {
        const dedupeKey = `${binding.matterId}\0${sessionId}\0${eventKind}\0${dedupeToken}`;
        if (!this.rememberDedupeKey(dedupeKey)) {
          continue;
        }
      }

      const debounceKey = `${binding.matterId}\0${sessionId}`;
      const existing = this.pending.get(debounceKey);
      const nextEntry: PendingMemberAnomaly = {
        matterId: binding.matterId,
        sessionId,
        eventKind,
        turnId: event.turnId,
        requestId: event.requestId,
        lastFailure:
          eventKind === 'member_failed'
            ? (event.lastFailure ?? this.options.getCachedFailure?.(sessionId))
            : undefined,
        observedAt: event.observedAt,
        coalescedCount: (existing?.coalescedCount ?? 0) + 1,
      };
      this.pending.set(debounceKey, nextEntry);

      if (!this.timers.has(debounceKey)) {
        const timer = setTimeout(() => {
          this.timers.delete(debounceKey);
          void this.flushKey(debounceKey).catch((error) => {
            if (!this.isStopped()) {
              this.host.log('warn', 'pier.matters.member_anomaly_flush_failed', {
                matterId: binding.matterId,
                sessionId,
                code: error instanceof PierError ? error.code : 'flush_failed',
              });
            }
          });
        }, this.debounceMs);
        timer.unref();
        this.timers.set(debounceKey, timer);
      }
    }
  }

  async onSupervisorIdle(supervisorSessionId: string): Promise<void> {
    if (this.isStopped()) return;
    const deferred = this.deferredBySupervisor.get(supervisorSessionId);
    if (!deferred || deferred.size === 0) return;
    this.deferredBySupervisor.delete(supervisorSessionId);
    for (const [debounceKey, entry] of deferred) {
      if (this.isStopped()) return;
      await this.deliverEntry(debounceKey, entry);
    }
  }

  private deferForSupervisor(
    supervisorSessionId: string,
    debounceKey: string,
    entry: PendingMemberAnomaly,
  ): void {
    let queue = this.deferredBySupervisor.get(supervisorSessionId);
    if (!queue) {
      queue = new Map();
      this.deferredBySupervisor.set(supervisorSessionId, queue);
    }
    if (!queue.has(debounceKey) && queue.size >= MAX_DEFERRED_PER_SUPERVISOR) {
      const oldest = queue.keys().next().value;
      if (oldest !== undefined) queue.delete(oldest);
    }
    queue.set(debounceKey, entry);
  }

  private async flushKey(debounceKey: string): Promise<void> {
    const entry = this.pending.get(debounceKey);
    if (!entry) return;
    this.pending.delete(debounceKey);
    await this.deliverEntry(debounceKey, entry);
  }

  private async deliverEntry(debounceKey: string, entry: PendingMemberAnomaly): Promise<void> {
    if (this.isStopped()) return;

    // Re-verify all guards immediately before delivery to eliminate TOCTOU races.
    const binding = await this.store.getBinding(entry.sessionId, entry.matterId);
    if (
      this.isStopped() ||
      !binding ||
      binding.role !== 'member' ||
      binding.workState !== 'active' ||
      binding.focused === false
    ) {
      return;
    }
    const matter = await this.store.getMatter(entry.matterId);
    if (
      this.isStopped() ||
      !matter ||
      matter.status !== 'active' ||
      !matter.policy.autoWakeSupervisors
    ) {
      return;
    }
    const openDelegations = await this.store.listDelegations({
      matterId: entry.matterId,
      childSessionId: entry.sessionId,
      onlyOpen: true,
    });
    if (this.isStopped() || openDelegations.length > 0) {
      return;
    }

    const coordinatorSessionId = await this.resolveActiveCoordinator(
      entry.matterId,
      entry.sessionId,
    );
    if (this.isStopped()) return;
    if (!coordinatorSessionId) {
      this.host.log('debug', 'pier.matters.member_anomaly_no_coordinator', {
        matterId: entry.matterId,
        sessionId: entry.sessionId,
        eventKind: entry.eventKind,
      });
      return;
    }

    if (isSupervisorBusy(this.options.getActivity(coordinatorSessionId))) {
      this.deferForSupervisor(coordinatorSessionId, debounceKey, entry);
      return;
    }

    let childSession: Session | undefined;
    try {
      const listed = await this.host.listSessions();
      childSession = listed.sessions.find((s) => s.id === entry.sessionId);
      const liveCoordinator = listed.sessions.find((s) => s.id === coordinatorSessionId);
      if (liveCoordinator && isSupervisorBusy(liveCoordinator.activity)) {
        this.deferForSupervisor(coordinatorSessionId, debounceKey, entry);
        return;
      }
    } catch (error) {
      this.host.log('warn', 'pier.matters.member_anomaly_catalog_unavailable', {
        matterId: entry.matterId,
        sessionId: entry.sessionId,
        coordinatorSessionId,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
    }
    if (this.isStopped()) return;

    const effectiveFailure =
      entry.eventKind === 'member_failed'
        ? (entry.lastFailure ??
          childSession?.lastFailure ??
          this.options.getCachedFailure?.(entry.sessionId))
        : undefined;
    const digest =
      entry.eventKind === 'member_failed'
        ? effectiveFailure
          ? formatDelegationFailureSummary(effectiveFailure)
          : '本轮执行失败'
        : '本轮已被人工中断';

    const text = formatMemberAnomalyEnvelope({
      eventKind: entry.eventKind,
      matterId: matter.id,
      matterTitle: matter.title,
      sessionId: entry.sessionId,
      sessionTitle: childSession?.title || entry.sessionId,
      digest,
      lastFailure: effectiveFailure,
      coalescedCount: entry.coalescedCount,
    });
    const requestId = randomUUID();
    try {
      await this.host.sendSystemMessage(coordinatorSessionId, text, requestId);
      this.host.log('info', 'pier.matters.member_anomaly_notified', {
        matterId: matter.id,
        sessionId: entry.sessionId,
        coordinatorSessionId,
        eventKind: entry.eventKind,
        requestId,
        coalescedCount: entry.coalescedCount,
      });
    } catch (error) {
      this.host.log('warn', 'pier.matters.member_anomaly_send_failed', {
        matterId: matter.id,
        sessionId: entry.sessionId,
        coordinatorSessionId,
        eventKind: entry.eventKind,
        requestId,
        code: error instanceof PierError ? error.code : 'send_failed',
      });
    }
  }
}
