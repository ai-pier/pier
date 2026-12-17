import { randomUUID } from 'node:crypto';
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
import {
  formatMatterCallbackEnvelope,
  matterLimits,
  type MatterCallbackEventItem,
  type MatterDelegation,
} from './model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MattersStoreLike } from './store-types.ts';

const DIGEST_READ_TIMEOUT_MS = 4500;
const HUMAN_SEND_BUSY_GRACE_MS = 1200;
const TRANSIENT_WAKE_RETRY_LIMIT = 10;
const TRANSIENT_WAKE_BASE_DELAY_MS = 1500;
const TRANSIENT_WAKE_MAX_DELAY_MS = 3000;
const TRANSIENT_WAKE_STEP_MS = 250;

function isTransientSupervisorBusyError(error: unknown): boolean {
  return error instanceof PierError && (error.code === 'send_in_progress' || error.status === 409);
}

function isCallbackPendingStatus(status: MatterDelegation['status']): boolean {
  return status === 'reviewing' || status === 'waiting-approval';
}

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
  private readonly flushing = new Set<string>();
  private readonly reviewCallbackDelivered = new Map<string, Set<string>>();
  private readonly transientWakeFailures = new Map<string, number>();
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

  private enqueueEventWork(work: () => Promise<void>): void {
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
  }

  private async emitDelegationEscalated(delegation: MatterDelegation) {
    const matter = await this.store.getMatter(delegation.matterId);
    this.host.emitPluginEvent({
      type: 'delegation.escalated',
      resourceId: delegation.id,
      sessionId: delegation.childSessionId,
      ...(matter?.ownerId && { ownerId: matter.ownerId }),
      payload: {
        delegationId: delegation.id,
        matterId: delegation.matterId,
        supervisorSessionId: delegation.supervisorSessionId,
        childSessionId: delegation.childSessionId,
        status: delegation.status,
        goal: delegation.goal,
        escalationRevision: delegation.escalationRevision,
        ...(delegation.escalation?.reason && { reason: delegation.escalation.reason }),
        ...(delegation.escalation?.options && { options: delegation.escalation.options }),
        ...(delegation.escalation?.raisedBy && { raisedBy: delegation.escalation.raisedBy }),
      },
    });
  }

  private async emitDelegationCompleted(delegation: MatterDelegation, trigger: string) {
    const matter = await this.store.getMatter(delegation.matterId);
    this.host.emitPluginEvent({
      type: 'delegation.completed',
      resourceId: delegation.id,
      sessionId: delegation.childSessionId,
      ...(matter?.ownerId && { ownerId: matter.ownerId }),
      payload: {
        delegationId: delegation.id,
        matterId: delegation.matterId,
        supervisorSessionId: delegation.supervisorSessionId,
        childSessionId: delegation.childSessionId,
        status: delegation.status,
        goal: delegation.goal,
        ...(delegation.lastSummary && { lastSummary: delegation.lastSummary }),
        trigger,
      },
    });
  }

  close() {
    this.closed = true;
    for (const entry of this.flushTimers.values()) clearTimeout(entry.timer);
    this.flushTimers.clear();
    this.reviewCallbackDelivered.clear();
    this.transientWakeFailures.clear();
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
          status: 'reviewing',
          autoRounds: latest.autoRounds + 1,
          lastChildActivity: childState,
          pendingCallback: true,
        });
        if (updated) {
          this.scheduleFlush(updated.supervisorSessionId);
          return updated;
        }
        return latest;
      }
      return (
        (await this.store.transitionDelegation(latest.id, {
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
    this.enqueueEventWork(async () => {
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
    this.enqueueEventWork(() => this.applyEventAsync(event, nextState, prevState));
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
            status: 'waiting-approval',
            lastChildActivity: 'waiting-approval',
            pendingCallback,
          });
          if (pendingCallback) this.scheduleFlush(delegation.supervisorSessionId);
          changed = true;
        } else if (delegation.lastChildActivity !== 'waiting-approval') {
          await this.store.transitionDelegation(delegation.id, {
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
            status: 'active',
            lastChildActivity: 'running',
            pendingCallback: false,
          });
          changed = true;
        } else if (delegation.lastChildActivity !== 'running') {
          await this.store.transitionDelegation(delegation.id, { lastChildActivity: 'running' });
          changed = true;
        }
      }
      if (changed) this.host.notifyWorkspaceChange();
      return;
    }

    if (nextState === 'idle' || nextState === 'failed' || nextState === 'interrupted') {
      // 1a. If this supervisor just finished a review turn after receiving reviewing callbacks,
      //     smoothly settle any still-reviewing delegations that were neither re-dispatched nor escalated.
      if (nextState === 'idle') {
        const deliveredReview = this.reviewCallbackDelivered.get(sessionId);
        const supervisorFinishedTurn =
          isTerminalTurnEvent(event) || prevState === 'running' || prevState === 'waiting-approval';
        if (deliveredReview?.size && supervisorFinishedTurn) {
          this.reviewCallbackDelivered.delete(sessionId);
          let settledAny = false;
          for (const delegationId of deliveredReview) {
            const current = await this.store.getDelegation(delegationId);
            if (
              !current ||
              current.supervisorSessionId !== sessionId ||
              current.status !== 'reviewing' ||
              current.pendingCallback
            ) {
              continue;
            }
            const childActivity = this.activityBySession.get(current.childSessionId);
            if (childActivity === 'running' || childActivity === 'waiting-approval') {
              continue;
            }
            const completed = await this.store.transitionDelegation(current.id, {
              status: 'completed',
              pendingCallback: false,
            });
            if (completed) {
              const childBinding = await this.store.getBinding(current.childSessionId);
              if (
                childBinding &&
                childBinding.role === 'member' &&
                childBinding.workState === 'active' &&
                !(
                  await this.store.listDelegations({
                    childSessionId: current.childSessionId,
                    onlyOpen: true,
                  })
                ).length
              ) {
                await this.store.updateSessionIndex(current.childSessionId, { workState: 'done' });
              }
              await this.emitDelegationCompleted(completed, 'supervisor_review_turn_idle');
              settledAny = true;
            }
          }
          if (settledAny) {
            this.host.notifyWorkspaceChange();
          }
        }
      } else {
        // Supervisor failed or was interrupted during review — do not auto-settle reviewing delegations.
        this.reviewCallbackDelivered.delete(sessionId);
      }

      // 1b. If this session is a supervisor with queued child callbacks, flush once it becomes idle.
      if (nextState === 'idle') {
        this.transientWakeFailures.delete(sessionId);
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
            await this.store.transitionDelegation(delegation.id, { lastChildActivity: nextState });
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
          if (escalated) await this.emitDelegationEscalated(escalated);
          changed = true;
          continue;
        }

        if (!autoWake) {
          await this.store.transitionDelegation(delegation.id, {
            status: 'reviewing',
            lastChildActivity: nextState,
            pendingCallback: false,
          });
          changed = true;
          continue;
        }

        await this.store.transitionDelegation(delegation.id, {
          status: 'reviewing',
          autoRounds: delegation.autoRounds + 1,
          lastChildActivity: nextState,
          pendingCallback: true,
        });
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

    const updated = (await this.store.transitionDelegation(delegation.id, {
      status: canWakeSupervisor ? 'reviewing' : 'needs-human',
      ...(canWakeSupervisor && { autoRounds: delegation.autoRounds + 1 }),
      lastSummary: reason,
      escalation,
      bumpEscalationRevision: true,
      pendingCallback: canWakeSupervisor,
    }))!;
    if (canWakeSupervisor) {
      this.scheduleFlush(updated.supervisorSessionId);
    }
    await this.emitDelegationEscalated(updated);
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
      void this.flushSupervisor(supervisorSessionId);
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

  async flushSupervisor(supervisorSessionId: string): Promise<void> {
    if (this.closed || this.flushing.has(supervisorSessionId)) return;
    const pending = await this.store.listDelegations({
      supervisorSessionId,
      onlyPendingCallbacks: true,
    });
    if (!pending.length) return;

    this.flushing.add(supervisorSessionId);
    try {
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
      // A human may have intervened or accepted the task during the native reads.
      // Consume only the still-pending events before sending the coalesced callback.
      const items: MatterCallbackEventItem[] = [];
      for (const [index, original] of batch.entries()) {
        const delegation = await this.store.getDelegation(original.id);
        if (!delegation?.pendingCallback || delegation.supervisorSessionId !== supervisorSessionId)
          continue;
        const { childSessionId, matterId } = delegation;
        const digest = digests[index];
        if (digest) await this.store.recordSessionDigest(childSessionId, digest);
        await this.store.transitionDelegation(delegation.id, {
          pendingCallback: false,
          lastSummary: digest,
        });
        items.push({
          delegationId: delegation.id,
          childSessionId,
          childTitle: sessionsById.get(childSessionId)?.title || childSessionId,
          matterId,
          matterTitle: (await this.store.requireMatter(matterId)).title,
          goal: delegation.goal,
          status: delegation.status,
          autoRounds: delegation.autoRounds,
          maxAutoRounds: delegation.maxAutoRounds,
          digest: digest ?? '（暂无法拉取子会话最新摘要，请查看会话详情）',
          escalationReason: delegation.escalation?.reason,
          escalationOptions: delegation.escalation?.options,
        });
      }
      if (!items.length) return;

      const callbackText = formatMatterCallbackEnvelope(items);
      try {
        await this.host.sendSystemMessage(supervisorSessionId, callbackText, randomUUID());
        this.transientWakeFailures.delete(supervisorSessionId);
        this.activityBySession.set(supervisorSessionId, 'running');
        this.bumpSessionEventSeq(supervisorSessionId);
        const reviewingIds = items
          .filter((item) => item.status === 'reviewing')
          .map((item) => item.delegationId);
        if (reviewingIds.length > 0) {
          const tracked =
            this.reviewCallbackDelivered.get(supervisorSessionId) ?? new Set<string>();
          for (const id of reviewingIds) tracked.add(id);
          this.reviewCallbackDelivered.set(supervisorSessionId, tracked);
        }
        this.host.log('info', 'pier.matters.supervisor_woken', {
          supervisorSessionId,
          delegationCount: items.length,
        });
      } catch (error) {
        const code = error instanceof PierError ? error.code : 'send_failed';
        if (isTransientSupervisorBusyError(error)) {
          const attempts = (this.transientWakeFailures.get(supervisorSessionId) ?? 0) + 1;
          if (attempts <= this.transientRetryLimit) {
            let restoredAny = false;
            for (const item of items) {
              const latest = await this.store.getDelegation(item.delegationId);
              if (
                !latest ||
                latest.supervisorSessionId !== supervisorSessionId ||
                !isCallbackPendingStatus(latest.status)
              ) {
                continue;
              }
              await this.store.transitionDelegation(latest.id, { pendingCallback: true });
              restoredAny = true;
            }
            if (restoredAny) {
              const retryDelayMs = Math.min(
                this.transientRetryMaxMs,
                this.transientRetryBaseMs + (attempts - 1) * TRANSIENT_WAKE_STEP_MS,
              );
              this.transientWakeFailures.set(supervisorSessionId, attempts);
              this.host.log('warn', 'pier.matters.supervisor_wake_deferred', {
                supervisorSessionId,
                code,
                attempt: attempts,
                retryDelayMs,
                delegationCount: items.length,
              });
              this.scheduleFlush(supervisorSessionId, retryDelayMs);
            } else {
              this.transientWakeFailures.delete(supervisorSessionId);
            }
            this.host.notifyWorkspaceChange();
            return;
          }
          this.transientWakeFailures.delete(supervisorSessionId);
        } else {
          this.transientWakeFailures.delete(supervisorSessionId);
        }
        this.host.log('warn', 'pier.matters.supervisor_wake_failed', {
          supervisorSessionId,
          code,
        });
        for (const item of items) {
          const latest = await this.store.getDelegation(item.delegationId);
          if (
            !latest ||
            latest.supervisorSessionId !== supervisorSessionId ||
            !isCallbackPendingStatus(latest.status)
          ) {
            continue;
          }
          const escalated = await this.store.transitionDelegation(latest.id, {
            status: 'needs-human',
            pendingCallback: false,
            escalation: {
              reason: `无法自动唤醒主控会话进行验收（${code}），请人工查看子会话结果。`,
              raisedBy: 'system',
              raisedAt: new Date().toISOString(),
            },
            bumpEscalationRevision: true,
          });
          if (escalated) await this.emitDelegationEscalated(escalated);
        }
      }
      this.host.notifyWorkspaceChange();
    } finally {
      this.flushing.delete(supervisorSessionId);
    }
  }
}
