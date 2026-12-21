import { CallbackDelivery } from './callback-delivery.ts';
import {
  PierError,
  extractMentionDigest,
  parseMentionEnvelope,
  type Activity,
  type Detail,
  type PierEvent,
  type Receipt,
  type Session,
} from '@ai-pier/core';
import { selectExchanges } from '@ai-pier/core/timeline';
import { matterLimits, type MatterDelegation } from './model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MattersStoreLike } from './store-types.ts';
import { emitFollowup, emitTransition } from './events.ts';

const DIGEST_READ_TIMEOUT_MS = 4500;
const HUMAN_SEND_BUSY_GRACE_MS = 1200;
const TRANSIENT_WAKE_RETRY_LIMIT = 10;
const TRANSIENT_WAKE_BASE_DELAY_MS = 1500;
const TRANSIENT_WAKE_MAX_DELAY_MS = 3000;
const TRANSIENT_WAKE_STEP_MS = 250;

function isTerminalActivityState(
  state: Activity['state'] | undefined,
): state is 'idle' | 'failed' | 'interrupted' {
  return state === 'idle' || state === 'failed' || state === 'interrupted';
}

function stripMarkdownToReplyPreview(raw: string, maxChars: number): string {
  const withoutEnvelopes = parseMentionEnvelope(raw).text;
  const cleaned = withoutEnvelopes
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/~~~[\s\S]*?~~~/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`\n]+)`/g, '$1')
    .replace(/<[^>]+>/g, ' ')
    .replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+\.[ \t]+)/gm, '')
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{2,}:?[ \t]*\|)+[ \t]*$/gm, ' ')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/(?<!\w)__([^_]+)__(?!\w)/g, '$1')
    .replace(/\*([^*\n]+)\*/g, '$1')
    .replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/[|]+/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function extractCoordinatorReply(detail: Detail): { replyAt: string; preview: string } | undefined {
  const exchanges = selectExchanges(detail.messages, { turns: detail.turns });
  const latest = exchanges.at(-1);
  if (!latest) return undefined;
  const userFacing = latest.answer.filter(
    (m) => m.role === 'assistant' && !m.presentation && !!m.text.trim(),
  );
  if (!userFacing.length) return undefined;
  const lastMsg = userFacing.at(-1)!;
  const joined = userFacing
    .map((m) => stripMarkdownToReplyPreview(m.text, matterLimits.replyPreviewChars * 2))
    .filter(Boolean)
    .join(' ')
    .trim();
  if (!joined) return undefined;
  const preview =
    joined.length <= matterLimits.replyPreviewChars
      ? joined
      : `${joined.slice(0, Math.max(1, matterLimits.replyPreviewChars - 1)).trimEnd()}…`;
  const replyAt =
    lastMsg.completedAt || lastMsg.at || detail.session.updatedAt || new Date().toISOString();
  return { replyAt, preview };
}

function eventActivityState(event: PierEvent): Activity['state'] | undefined {
  if (
    (event.type === 'session.activity' || event.type === 'session.discovered') &&
    event.activity
  ) {
    return event.activity.state;
  }
  if (event.type === 'turn.started') return 'running';
  if (event.type === 'turn.completed') return 'idle';
  if (event.type === 'turn.failed') return 'failed';
  if (event.type === 'turn.interrupted') return 'interrupted';
  return undefined;
}

function isTerminalTurnEvent(event: PierEvent): boolean {
  return (
    event.type === 'turn.completed' ||
    event.type === 'turn.failed' ||
    event.type === 'turn.interrupted'
  );
}

export class RecursiveDelegationEngine {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly coalesceMs: number;
  private readonly transientRetryBaseMs: number;
  private readonly transientRetryMaxMs: number;
  private readonly transientRetryLimit: number;
  private readonly activityBySession = new Map<string, Activity['state']>();
  private readonly sessionEventSeq = new Map<string, number>();
  private readonly flushTimers = new Map<string, { timer: NodeJS.Timeout; dueAt: number }>();
  // A timer that matures during a flush owes one more pass after it completes.
  private readonly flushing = new Map<string, boolean>();
  private readonly onCallbackReleased = (supervisor: string) => this.scheduleFlush(supervisor);
  private readonly callbacks: CallbackDelivery;
  private readonly humanSendPendingSince = new Map<string, number>();
  private eventQueue: Promise<void> = Promise.resolve();
  private closed = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options?: {
      coalesceMs?: number;
      transientRetryBaseMs?: number;
      transientRetryMaxMs?: number;
      transientRetryLimit?: number;
    },
  ) {
    this.store = store;
    this.host = host;
    this.coalesceMs = options?.coalesceMs ?? 800;
    this.transientRetryBaseMs = options?.transientRetryBaseMs ?? TRANSIENT_WAKE_BASE_DELAY_MS;
    this.transientRetryMaxMs = Math.max(
      this.transientRetryBaseMs,
      options?.transientRetryMaxMs ?? TRANSIENT_WAKE_MAX_DELAY_MS,
    );
    this.transientRetryLimit = options?.transientRetryLimit ?? TRANSIENT_WAKE_RETRY_LIMIT;
    this.callbacks = new CallbackDelivery(store, host, {
      retryLimit: this.transientRetryLimit,
      stopped: () => this.closed,
      blocked: (child) => {
        const state = this.activityBySession.get(child);
        return (
          state === 'running' ||
          state === 'waiting-approval' ||
          this.humanSendGraceRemainingMs(child) > 0
        );
      },
      schedule: (supervisor, attempt) =>
        this.scheduleFlush(
          supervisor,
          Math.min(
            this.transientRetryMaxMs,
            this.transientRetryBaseMs + (attempt - 1) * TRANSIENT_WAKE_STEP_MS,
          ),
        ),
    });
    store.callbackReleases.on('released', this.onCallbackReleased);
  }

  private bumpSessionEventSeq(sessionId: string) {
    this.sessionEventSeq.set(sessionId, (this.sessionEventSeq.get(sessionId) ?? 0) + 1);
  }

  private humanSendGraceRemainingMs(sessionId: string): number {
    const since = this.humanSendPendingSince.get(sessionId);
    if (since === undefined) return 0;
    const remaining = HUMAN_SEND_BUSY_GRACE_MS - (Date.now() - since);
    if (remaining <= 0) {
      this.humanSendPendingSince.delete(sessionId);
      return 0;
    }
    return remaining;
  }

  private enqueueEventWork(work: () => Promise<void>) {
    this.eventQueue = this.eventQueue
      .then(async () => {
        if (this.closed) return;
        await work();
      })
      .catch((error) => {
        if (!this.closed) {
          this.host.log('warn', 'pier.matters.engine_event_failed', {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      });
    return this.eventQueue;
  }

  close() {
    this.closed = true;
    this.store.callbackReleases.off('released', this.onCallbackReleased);
    for (const entry of this.flushTimers.values()) clearTimeout(entry.timer);
    this.flushTimers.clear();
    this.humanSendPendingSince.clear();
    this.sessionEventSeq.clear();
  }

  /** Called right after dispatching a fresh child session so its first idle transition triggers review. */
  async markChildRunning(delegationId: string, childSessionId: string) {
    this.activityBySession.set(childSessionId, 'running');
    this.bumpSessionEventSeq(childSessionId);
    await this.store.transitionDelegation(delegationId, {
      status: 'active',
      lastChildActivity: 'running',
      pendingCallback: false,
    });
  }

  sessionEventSequence(sessionId: string): number {
    return this.sessionEventSeq.get(sessionId) ?? 0;
  }

  /**
   * Reconcile child state after resolving an escalation by sending a decision message to the child.
   * Preserves synchronous failures/completions observed during send instead of overwriting them with running.
   */
  async observeEscalationResolvedChild(
    delegation: MatterDelegation,
    turnStatus: Receipt['turnStatus'] | undefined,
    seqBeforeSend: number,
  ): Promise<MatterDelegation> {
    if (this.closed) return delegation;
    const childId = delegation.childSessionId;
    let terminalState: 'idle' | 'failed' | 'interrupted' | undefined =
      turnStatus === 'failed' ? 'failed' : undefined;

    const observedDuringSend = this.sessionEventSequence(childId) > seqBeforeSend;
    const cachedState = this.activityBySession.get(childId);

    if (!terminalState && observedDuringSend) {
      if (cachedState === 'waiting-approval') {
        const autoWake =
          (await this.store.getMatter(delegation.matterId))?.policy.autoWakeSupervisors ?? true;
        const updated =
          (await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'waiting-approval',
            lastChildActivity: 'waiting-approval',
            pendingCallback: autoWake,
          })) ?? delegation;
        if (autoWake) this.scheduleFlush(updated.supervisorSessionId);
        return updated;
      }
      if (isTerminalActivityState(cachedState)) {
        terminalState = cachedState;
      }
    }

    if (terminalState) {
      this.activityBySession.set(childId, terminalState);
      if (await this.store.hasOpenChildDelegations(childId)) {
        return (
          (await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            lastChildActivity: terminalState,
            pendingCallback: false,
          })) ?? delegation
        );
      }
      const autoWake =
        (await this.store.getMatter(delegation.matterId))?.policy.autoWakeSupervisors ?? true;
      if (autoWake && delegation.autoRounds < delegation.maxAutoRounds) {
        const updated =
          (await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'reviewing',
            autoRounds: delegation.autoRounds + 1,
            lastChildActivity: terminalState,
            pendingCallback: true,
          })) ?? delegation;
        this.scheduleFlush(updated.supervisorSessionId);
        return updated;
      }
      return (
        (await this.store.transitionDelegation(delegation.id, {
          expected: delegation,
          status: 'reviewing',
          lastChildActivity: terminalState,
          pendingCallback: false,
        })) ?? delegation
      );
    }

    await this.markChildRunning(delegation.id, childId);
    return (await this.store.getDelegation(delegation.id)) ?? delegation;
  }

  /** Sync initial activity if a delegation is attached to an already-running child session. */
  async observeDelegationCreated(delegation: MatterDelegation) {
    const state = this.activityBySession.get(delegation.childSessionId);
    if (state === 'running' || state === 'waiting-approval') {
      await this.store.transitionDelegation(delegation.id, {
        expected: delegation,
        status: state === 'waiting-approval' ? 'waiting-approval' : 'active',
        lastChildActivity: state,
      });
    }
  }

  /** Reconcile child session activity when a paused or escalated delegation is resumed to active. */
  async observeDelegationResumed(
    previous: MatterDelegation,
    current: MatterDelegation,
  ): Promise<MatterDelegation> {
    if (this.closed || previous.status === 'active' || current.status !== 'active') {
      return current;
    }
    if (await this.store.hasOpenChildDelegations(current.childSessionId)) {
      return current;
    }

    const seqBeforeList = this.sessionEventSeq.get(current.childSessionId) ?? 0;
    let liveChild: Session | undefined;
    try {
      const list = await this.host.listSessions();
      liveChild = list.sessions.find((s) => s.id === current.childSessionId);
    } catch (error) {
      this.host.log('warn', 'pier.matters.catalog_unavailable', {
        sessionId: current.childSessionId,
        code: error instanceof PierError ? error.code : 'catalog_failed',
      });
    }
    if (this.closed) return (await this.store.getDelegation(current.id)) ?? current;

    const latest = await this.store.getDelegation(current.id);
    if (!latest || latest.status !== 'active') {
      return latest ?? current;
    }
    if (await this.store.hasOpenChildDelegations(latest.childSessionId)) {
      return latest;
    }

    const seqAfterList = this.sessionEventSeq.get(latest.childSessionId) ?? 0;
    const cachedState = this.activityBySession.get(latest.childSessionId);
    const liveState = liveChild?.activity.state;
    const childState =
      seqAfterList !== seqBeforeList
        ? cachedState
        : liveState && liveState !== 'unknown'
          ? liveState
          : cachedState;

    if (childState === 'running' || childState === 'waiting-approval') {
      if (seqAfterList === seqBeforeList) {
        this.activityBySession.set(latest.childSessionId, childState);
      }
      const nextStatus = childState === 'waiting-approval' ? 'waiting-approval' : 'active';
      if (latest.status !== nextStatus || latest.lastChildActivity !== childState) {
        return (
          (await this.store.transitionDelegation(latest.id, {
            expected: latest,
            status: nextStatus,
            lastChildActivity: childState,
          })) ?? latest
        );
      }
      return latest;
    }

    if (isTerminalActivityState(childState)) {
      if (seqAfterList === seqBeforeList) {
        this.activityBySession.set(latest.childSessionId, childState);
      }
      const resumedFromSuspension =
        previous.status === 'paused-by-human' ||
        previous.status === 'needs-human' ||
        previous.status === 'waiting-approval';
      const hadChildWork =
        previous.lastChildActivity !== undefined ||
        latest.lastChildActivity !== undefined ||
        previous.autoRounds > 0;
      if (!resumedFromSuspension || !hadChildWork) {
        return latest;
      }

      const matter = await this.store.getMatter(latest.matterId);
      const autoWake = matter?.policy.autoWakeSupervisors ?? true;
      if (autoWake && latest.autoRounds < latest.maxAutoRounds) {
        const updated = await this.store.transitionDelegation(latest.id, {
          expected: latest,
          status: 'reviewing',
          autoRounds: latest.autoRounds + 1,
          lastChildActivity: childState,
          pendingCallback: true,
        });
        if (updated) {
          emitFollowup(this.host, updated);
          this.scheduleFlush(updated.supervisorSessionId);
          return updated;
        }
        return latest;
      }
      return (
        (await this.store.transitionDelegation(latest.id, {
          expected: latest,
          status: 'reviewing',
          lastChildActivity: childState,
          pendingCallback: false,
        })) ?? latest
      );
    }

    return latest;
  }

  handleHumanSend(sessionId: string) {
    if (this.closed) return;
    this.humanSendPendingSince.set(sessionId, Date.now());
    return this.enqueueEventWork(async () => {
      const incoming = await this.store.listDelegations({
        childSessionId: sessionId,
        onlyOpen: true,
      });
      let changed = false;
      for (const delegation of incoming) {
        if (
          delegation.status === 'active' ||
          delegation.status === 'reviewing' ||
          delegation.status === 'waiting-approval' ||
          delegation.status === 'needs-human'
        ) {
          const wasEscalated = delegation.status === 'needs-human';
          const resolvedEscalation =
            wasEscalated && delegation.escalation
              ? {
                  ...delegation.escalation,
                  resolvedAt: delegation.escalation.resolvedAt ?? new Date().toISOString(),
                  resolution: delegation.escalation.resolution ?? '用户已手动发消息介入处理。',
                }
              : undefined;
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'paused-by-human',
            pendingCallback: false,
            lastSummary: wasEscalated
              ? '用户已手动发消息接管该子会话，已解除待介入告警并暂停自动回调。'
              : '用户已手动接管该子会话，已暂停自动回调。',
            ...(resolvedEscalation && { escalation: resolvedEscalation }),
          });
          changed = true;
        }
      }
      if (changed) this.host.notifyWorkspaceChange();
    });
  }

  handleEvent(event: PierEvent) {
    if (this.closed) return;
    const nextState = eventActivityState(event);
    if (!nextState) return;
    const sessionId = event.sessionId;
    const prevState = this.activityBySession.get(sessionId);
    this.activityBySession.set(sessionId, nextState);
    this.bumpSessionEventSeq(sessionId);
    if (nextState === 'waiting-approval' || nextState === 'running') {
      this.humanSendPendingSince.delete(sessionId);
    } else if (prevState === 'running' || prevState === 'waiting-approval') {
      this.humanSendPendingSince.delete(sessionId);
    }
    return this.enqueueEventWork(() => this.applyEventAsync(event, nextState, prevState));
  }

  private async applyEventAsync(
    event: PierEvent,
    nextState: Activity['state'],
    prevState: Activity['state'] | undefined,
  ) {
    const sessionId = event.sessionId;

    if (nextState === 'waiting-approval') {
      const incoming = await this.store.listDelegations({
        childSessionId: sessionId,
        onlyOpen: true,
      });
      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status === 'active' || delegation.status === 'reviewing') {
          const pendingCallback = (await this.store.requireMatter(delegation.matterId)).policy
            .autoWakeSupervisors;
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'waiting-approval',
            lastChildActivity: 'waiting-approval',
            pendingCallback,
          });
          if (pendingCallback) this.scheduleFlush(delegation.supervisorSessionId);
          changed = true;
        } else if (delegation.lastChildActivity !== 'waiting-approval') {
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            lastChildActivity: 'waiting-approval',
          });
          changed = true;
        }
      }
      if (changed) this.host.notifyWorkspaceChange();
      return;
    }

    if (nextState === 'running') {
      const incoming = await this.store.listDelegations({
        childSessionId: sessionId,
        onlyOpen: true,
      });
      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status === 'waiting-approval' || delegation.status === 'reviewing') {
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'active',
            lastChildActivity: 'running',
            pendingCallback: false,
          });
          changed = true;
        } else if (delegation.lastChildActivity !== 'running') {
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            lastChildActivity: 'running',
          });
          changed = true;
        }
      }
      if (changed) this.host.notifyWorkspaceChange();
      return;
    }

    if (nextState === 'idle' || nextState === 'failed' || nextState === 'interrupted') {
      // A session-level idle edge carries no review identity.
      if (
        event.type === 'turn.completed' ||
        event.type === 'turn.failed' ||
        event.type === 'turn.interrupted'
      ) {
        await this.callbacks.terminal(sessionId, {
          type: event.type,
          turnId: event.turnId,
          requestId: event.requestId,
        });
      }

      // 1b. If this session is a supervisor with queued child callbacks, flush once it becomes idle.
      if (nextState === 'idle') {
        const queued = await this.store.listDelegations({
          supervisorSessionId: sessionId,
          onlyPendingCallbacks: true,
        });
        if (queued.length > 0) {
          this.scheduleFlush(sessionId);
        }
        // 1c. Record substantive user-facing reply preview for coordinator sessions only.
        const priorState = prevState ?? event.previousState;
        const finishedTurn =
          event.type === 'turn.completed' ||
          priorState === 'running' ||
          priorState === 'waiting-approval' ||
          priorState === 'waiting-input';
        if (finishedTurn && (await this.store.getBinding(sessionId))?.role === 'coordinator') {
          void this.recordCoordinatorReply(sessionId);
        }
      }

      // 2. Recursive completion bubble-up: do NOT bubble up if this session is a middle-layer
      //    coordinator still waiting on its own open child delegations!
      if (await this.store.hasOpenChildDelegations(sessionId)) {
        return;
      }

      const incoming = await this.store.listDelegations({
        childSessionId: sessionId,
        onlyOpen: true,
      });
      if (!incoming.length) return;

      const sawWork =
        isTerminalTurnEvent(event) || prevState === 'running' || prevState === 'waiting-approval';

      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status === 'paused-by-human' || delegation.status === 'needs-human') {
          if (
            (sawWork || delegation.lastChildActivity === 'running') &&
            delegation.lastChildActivity !== nextState
          ) {
            await this.store.transitionDelegation(delegation.id, {
              expected: delegation,
              lastChildActivity: nextState,
            });
            changed = true;
          }
          continue;
        }
        if (delegation.status !== 'active' && delegation.status !== 'waiting-approval') continue;
        if (!sawWork && delegation.lastChildActivity !== 'running') continue;

        const matter = await this.store.getMatter(delegation.matterId);
        const autoWake = matter?.policy.autoWakeSupervisors ?? true;

        if (delegation.autoRounds >= delegation.maxAutoRounds) {
          const escalated = await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'needs-human',
            lastChildActivity: nextState,
            pendingCallback: false,
            lastSummary: `已达到自动推进轮次上限（${delegation.autoRounds}/${delegation.maxAutoRounds}），请人工确认结果或继续推进。`,
            escalation: {
              reason: `子任务已自动推进 ${delegation.autoRounds}/${delegation.maxAutoRounds} 轮仍未收口，已触发熔断等待人工核查。`,
              options: [
                '查看子会话并直接验收收口',
                '重置自动轮次让主会话继续推进',
                '手动接管子会话',
              ],
              raisedBy: 'system',
              raisedAt: new Date().toISOString(),
            },
            bumpEscalationRevision: true,
          });
          if (escalated)
            await emitTransition(this.host, this.store, 'delegation.escalated', escalated);
          changed = true;
          continue;
        }

        if (!autoWake) {
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'reviewing',
            lastChildActivity: nextState,
            pendingCallback: false,
          });
          changed = true;
          continue;
        }

        const updated = await this.store.transitionDelegation(delegation.id, {
          expected: delegation,
          status: 'reviewing',
          autoRounds: delegation.autoRounds + 1,
          lastChildActivity: nextState,
          pendingCallback: true,
        });
        if (updated) emitFollowup(this.host, updated);
        changed = true;
        this.scheduleFlush(delegation.supervisorSessionId);
      }
      if (changed) this.host.notifyWorkspaceChange();
    }
  }

  async escalate(
    delegationId: string,
    input: {
      reason: string;
      options?: readonly string[];
      raisedBy?: string;
      toHuman?: boolean;
    },
  ): Promise<MatterDelegation> {
    const delegation = await this.store.requireDelegation(delegationId);
    const reason = input.reason.trim();
    if (!reason || reason.length > matterLimits.escalationReasonChars) {
      throw new PierError(
        'invalid_request',
        `升级原因不能为空且不超过 ${matterLimits.escalationReasonChars} 字。`,
        400,
      );
    }
    const cleanOptions = (input.options ?? [])
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, matterLimits.maxEscalationOptions)
      .map((item) => item.slice(0, matterLimits.escalationOptionChars));
    const escalation = {
      reason,
      ...(cleanOptions.length && { options: cleanOptions }),
      raisedBy: input.raisedBy?.trim() || 'coordinator',
      raisedAt: new Date().toISOString(),
    };
    const toHuman = input.toHuman !== false;
    const matter = await this.store.getMatter(delegation.matterId);
    const canWakeSupervisor =
      !toHuman &&
      (matter?.policy.autoWakeSupervisors ?? true) &&
      delegation.autoRounds < delegation.maxAutoRounds;

    const updated = await this.store.transitionDelegation(delegation.id, {
      expected: delegation,
      status: canWakeSupervisor ? 'reviewing' : 'needs-human',
      ...(canWakeSupervisor && { autoRounds: delegation.autoRounds + 1 }),
      lastSummary: reason,
      escalation,
      bumpEscalationRevision: true,
      pendingCallback: canWakeSupervisor,
    });
    if (!updated) throw new PierError('delegation_changed', '托管任务已变化，请重新核对。', 409);
    if (canWakeSupervisor) {
      emitFollowup(this.host, updated);
      this.scheduleFlush(updated.supervisorSessionId);
    }
    await emitTransition(this.host, this.store, 'delegation.escalated', updated);
    this.host.notifyWorkspaceChange();
    return updated;
  }

  scheduleFlush(supervisorSessionId: string, delayMs = this.coalesceMs) {
    if (this.closed) return;
    const normalizedDelay = Math.max(0, delayMs);
    const dueAt = Date.now() + normalizedDelay;
    const existing = this.flushTimers.get(supervisorSessionId);
    if (existing) {
      if (existing.dueAt <= dueAt) return;
      clearTimeout(existing.timer);
      this.flushTimers.delete(supervisorSessionId);
    }
    const timer = setTimeout(() => {
      this.flushTimers.delete(supervisorSessionId);
      if (this.flushing.has(supervisorSessionId)) {
        this.flushing.set(supervisorSessionId, true);
        return;
      }
      void this.flushSupervisor(supervisorSessionId).catch((error) => {
        this.host.log('error', 'pier.matters.callback_flush_failed', {
          supervisorSessionId,
          code: error instanceof PierError ? error.code : 'flush_failed',
        });
      });
    }, normalizedDelay);
    timer.unref();
    this.flushTimers.set(supervisorSessionId, { timer, dueAt });
  }

  private async readSessionLatestTurnSafe(sessionId: string): Promise<Detail | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PierError('digest_timeout', '摘要读取超时。', 504)),
        DIGEST_READ_TIMEOUT_MS,
      );
    });
    try {
      return await Promise.race([this.host.readSession(sessionId, 1), timeout]);
    } catch (error) {
      this.host.log('warn', 'pier.matters.digest_unavailable', {
        sessionId,
        code: error instanceof PierError ? error.code : 'read_failed',
      });
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  private async readDigestSafe(sessionId: string): Promise<string | undefined> {
    const detail = await this.readSessionLatestTurnSafe(sessionId);
    return detail ? extractMentionDigest(detail) : undefined;
  }

  async recordCoordinatorReply(sessionId: string): Promise<boolean> {
    if (this.closed) return false;
    const binding = await this.store.getBinding(sessionId);
    if (!binding || binding.role !== 'coordinator') return false;
    const detail = await this.readSessionLatestTurnSafe(sessionId);
    if (this.closed || !detail) return false;
    const latestBinding = await this.store.getBinding(sessionId);
    if (!latestBinding || latestBinding.role !== 'coordinator') return false;
    const reply = extractCoordinatorReply(detail);
    if (!reply) return false;
    const updated = await this.store.recordSessionReply(sessionId, reply.replyAt, reply.preview);
    if (updated) {
      this.host.notifyWorkspaceChange();
    }
    return updated;
  }

  async recoverCallbacks(): Promise<void> {
    const work = await this.store.listDelegations({ onlyCallbacks: true });
    await this.callbacks.reconcile(work);
    for (const supervisor of new Set(
      work.filter((d) => d.pendingCallback).map((d) => d.supervisorSessionId),
    )) {
      this.scheduleFlush(supervisor);
    }
  }

  async flushSupervisor(supervisorSessionId: string): Promise<void> {
    if (this.closed || this.flushing.has(supervisorSessionId)) return;
    this.flushing.set(supervisorSessionId, false);
    try {
      const work = await this.store.listDelegations({ supervisorSessionId, onlyCallbacks: true });
      await this.callbacks.reconcile(work);
      if (this.closed || !work.some((d) => d.pendingCallback)) return;

      const seqBeforeList = this.sessionEventSeq.get(supervisorSessionId) ?? 0;
      let sessionsById: Map<string, Session>;
      try {
        const list = await this.host.listSessions();
        sessionsById = new Map(list.sessions.map((s) => [s.id, s]));
      } catch (error) {
        this.host.log('warn', 'pier.matters.catalog_unavailable', {
          supervisorSessionId,
          code: error instanceof PierError ? error.code : 'catalog_failed',
        });
        return;
      }
      if (this.closed) return;

      const liveSupervisor = sessionsById.get(supervisorSessionId);
      const seqAfterList = this.sessionEventSeq.get(supervisorSessionId) ?? 0;
      const cachedState = this.activityBySession.get(supervisorSessionId);
      const liveState = liveSupervisor?.activity.state;
      const supervisorState =
        seqAfterList !== seqBeforeList
          ? cachedState
          : liveState && liveState !== 'unknown'
            ? liveState
            : cachedState;
      if (seqAfterList === seqBeforeList && liveState && liveState !== 'unknown') {
        this.activityBySession.set(supervisorSessionId, liveState);
      }
      // Never interrupt a supervisor that is currently running or awaiting approval (e.g. chatting with human).
      if (supervisorState === 'running' || supervisorState === 'waiting-approval') {
        return;
      }
      const humanGraceBefore = this.humanSendGraceRemainingMs(supervisorSessionId);
      if (humanGraceBefore > 0) {
        this.scheduleFlush(supervisorSessionId, humanGraceBefore);
        return;
      }

      // Re-read pending delegations inside the lock in case one was paused/cancelled while reading catalog.
      const batch = await this.store.listDelegations({
        supervisorSessionId,
        onlyPendingCallbacks: true,
      });
      if (!batch.length) return;

      const titles = new Map<string, string>();
      for (const d of batch) {
        if (!titles.has(d.matterId))
          titles.set(d.matterId, (await this.store.requireMatter(d.matterId)).title);
      }
      const digests = await Promise.all(batch.map((d) => this.readDigestSafe(d.childSessionId)));
      if (this.closed) return;
      // Re-check supervisor activity after async digest reads in case a user sent a message during the reads.
      const postDigestState = this.activityBySession.get(supervisorSessionId);
      if (postDigestState === 'running' || postDigestState === 'waiting-approval') {
        return;
      }
      const humanGraceAfter = this.humanSendGraceRemainingMs(supervisorSessionId);
      if (humanGraceAfter > 0) {
        this.scheduleFlush(supervisorSessionId, humanGraceAfter);
        return;
      }
      const candidates = batch
        .map((delegation, i) => ({ delegation, digest: digests[i] }))
        .filter(({ delegation: d }) => {
          const child = sessionsById.get(d.childSessionId)?.activity.state;
          return (
            this.humanSendGraceRemainingMs(d.childSessionId) === 0 &&
            (d.status !== 'reviewing' ||
              (child !== 'running' &&
                child !== 'waiting-approval' &&
                this.activityBySession.get(d.childSessionId) !== 'running' &&
                this.activityBySession.get(d.childSessionId) !== 'waiting-approval'))
          );
        });
      if (!candidates.length) return;
      const sequence = this.sessionEventSequence(supervisorSessionId);
      const sent = await this.callbacks.send(supervisorSessionId, candidates, sessionsById, titles);
      if (sent && !this.closed && sequence === this.sessionEventSequence(supervisorSessionId)) {
        this.activityBySession.set(supervisorSessionId, 'running');
        this.bumpSessionEventSeq(supervisorSessionId);
      }
    } finally {
      const requested = this.flushing.get(supervisorSessionId);
      this.flushing.delete(supervisorSessionId);
      if (requested && !this.flushTimers.has(supervisorSessionId))
        this.scheduleFlush(supervisorSessionId, 0);
    }
  }
}
