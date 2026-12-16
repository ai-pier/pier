import { randomUUID } from 'node:crypto';
import {
  PierError,
  extractMentionDigest,
  type Activity,
  type PierEvent,
  type Session,
} from '@ai-pier/core';
import {
  formatMatterCallbackEnvelope,
  matterLimits,
  type MatterCallbackEventItem,
  type MatterDelegation,
} from './model.ts';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import type { MattersStore } from './store.ts';

const DIGEST_READ_TIMEOUT_MS = 4500;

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
  private readonly store: MattersStore;
  private readonly host: PierPluginServerHost;
  private readonly coalesceMs: number;
  private readonly activityBySession = new Map<string, Activity['state']>();
  private readonly flushTimers = new Map<string, NodeJS.Timeout>();
  private readonly flushing = new Set<string>();
  private readonly reviewCallbackDelivered = new Map<string, Set<string>>();
  private closed = false;

  constructor(store: MattersStore, host: PierPluginServerHost, options?: { coalesceMs?: number }) {
    this.store = store;
    this.host = host;
    this.coalesceMs = options?.coalesceMs ?? 800;
  }

  private emitDelegationEscalated(delegation: MatterDelegation) {
    const matter = this.store.getMatter(delegation.matterId);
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
        ...(delegation.escalation?.reason && { reason: delegation.escalation.reason }),
        ...(delegation.escalation?.options && { options: delegation.escalation.options }),
        ...(delegation.escalation?.raisedBy && { raisedBy: delegation.escalation.raisedBy }),
      },
    });
  }

  private emitDelegationCompleted(delegation: MatterDelegation, trigger: string) {
    const matter = this.store.getMatter(delegation.matterId);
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
    for (const timer of this.flushTimers.values()) clearTimeout(timer);
    this.flushTimers.clear();
    this.reviewCallbackDelivered.clear();
  }

  /** Called right after dispatching a fresh child session so its first idle transition triggers review. */
  markChildRunning(delegationId: string, childSessionId: string) {
    this.activityBySession.set(childSessionId, 'running');
    this.store.transitionDelegation(delegationId, {
      status: 'active',
      lastChildActivity: 'running',
      pendingCallback: false,
    });
  }

  /** Sync initial activity if a delegation is attached to an already-running child session. */
  observeDelegationCreated(delegation: MatterDelegation) {
    const state = this.activityBySession.get(delegation.childSessionId);
    if (state === 'running' || state === 'waiting-approval') {
      this.store.transitionDelegation(delegation.id, {
        status: state === 'waiting-approval' ? 'waiting-approval' : 'active',
        lastChildActivity: state,
      });
    }
  }

  handleHumanSend(sessionId: string) {
    if (this.closed) return;
    const incoming = this.store.listDelegations({ childSessionId: sessionId, onlyOpen: true });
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
        this.store.transitionDelegation(delegation.id, {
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
  }

  handleEvent(event: PierEvent) {
    if (this.closed) return;
    const nextState = eventActivityState(event);
    if (!nextState) return;
    const sessionId = event.sessionId;
    const prevState = this.activityBySession.get(sessionId);
    this.activityBySession.set(sessionId, nextState);

    if (nextState === 'waiting-approval') {
      const incoming = this.store.listDelegations({ childSessionId: sessionId, onlyOpen: true });
      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status === 'active' || delegation.status === 'reviewing') {
          const pendingCallback = this.store.requireMatter(delegation.matterId).policy
            .autoWakeSupervisors;
          this.store.transitionDelegation(delegation.id, {
            status: 'waiting-approval',
            lastChildActivity: 'waiting-approval',
            pendingCallback,
          });
          if (pendingCallback) this.scheduleFlush(delegation.supervisorSessionId);
          changed = true;
        }
      }
      if (changed) this.host.notifyWorkspaceChange();
      return;
    }

    if (nextState === 'running') {
      const incoming = this.store.listDelegations({ childSessionId: sessionId, onlyOpen: true });
      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status === 'waiting-approval' || delegation.status === 'reviewing') {
          this.store.transitionDelegation(delegation.id, {
            status: 'active',
            lastChildActivity: 'running',
            pendingCallback: false,
          });
          changed = true;
        } else if (delegation.status === 'active' && delegation.lastChildActivity !== 'running') {
          this.store.transitionDelegation(delegation.id, { lastChildActivity: 'running' });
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
            const current = this.store.getDelegation(delegationId);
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
            const completed = this.store.transitionDelegation(current.id, {
              status: 'completed',
              pendingCallback: false,
            });
            if (completed) {
              const childBinding = this.store.getBinding(current.childSessionId);
              if (
                childBinding &&
                childBinding.role === 'member' &&
                childBinding.workState === 'active' &&
                !this.store.listDelegations({
                  childSessionId: current.childSessionId,
                  onlyOpen: true,
                }).length
              ) {
                this.store.updateSessionIndex(current.childSessionId, { workState: 'done' });
              }
              this.emitDelegationCompleted(completed, 'supervisor_review_turn_idle');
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
        const queued = this.store.listDelegations({
          supervisorSessionId: sessionId,
          onlyPendingCallbacks: true,
        });
        if (queued.length > 0) {
          this.scheduleFlush(sessionId);
        }
      }

      // 2. Recursive completion bubble-up: do NOT bubble up if this session is a middle-layer
      //    coordinator still waiting on its own open child delegations!
      if (this.store.hasOpenChildDelegations(sessionId)) {
        return;
      }

      const incoming = this.store.listDelegations({ childSessionId: sessionId, onlyOpen: true });
      if (!incoming.length) return;

      const sawWork =
        isTerminalTurnEvent(event) || prevState === 'running' || prevState === 'waiting-approval';

      let changed = false;
      for (const delegation of incoming) {
        if (delegation.status !== 'active' && delegation.status !== 'waiting-approval') continue;
        if (!sawWork && delegation.lastChildActivity !== 'running') continue;

        const matter = this.store.getMatter(delegation.matterId);
        const autoWake = matter?.policy.autoWakeSupervisors ?? true;

        if (delegation.autoRounds >= delegation.maxAutoRounds) {
          const escalated = this.store.transitionDelegation(delegation.id, {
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
          });
          if (escalated) this.emitDelegationEscalated(escalated);
          changed = true;
          continue;
        }

        if (!autoWake) {
          this.store.transitionDelegation(delegation.id, {
            status: 'reviewing',
            lastChildActivity: nextState,
            pendingCallback: false,
          });
          changed = true;
          continue;
        }

        this.store.transitionDelegation(delegation.id, {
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

  escalate(
    delegationId: string,
    input: {
      reason: string;
      options?: readonly string[];
      raisedBy?: string;
      toHuman?: boolean;
    },
  ): MatterDelegation {
    const delegation = this.store.requireDelegation(delegationId);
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
    const matter = this.store.getMatter(delegation.matterId);
    const canWakeSupervisor =
      !toHuman &&
      (matter?.policy.autoWakeSupervisors ?? true) &&
      delegation.autoRounds < delegation.maxAutoRounds;

    const updated = this.store.transitionDelegation(delegation.id, {
      status: canWakeSupervisor ? 'reviewing' : 'needs-human',
      ...(canWakeSupervisor && { autoRounds: delegation.autoRounds + 1 }),
      lastSummary: reason,
      escalation,
      pendingCallback: canWakeSupervisor,
    })!;
    if (canWakeSupervisor) {
      this.scheduleFlush(updated.supervisorSessionId);
    }
    this.emitDelegationEscalated(updated);
    this.host.notifyWorkspaceChange();
    return updated;
  }

  scheduleFlush(supervisorSessionId: string) {
    if (this.closed) return;
    if (this.flushTimers.has(supervisorSessionId)) return;
    const timer = setTimeout(() => {
      this.flushTimers.delete(supervisorSessionId);
      void this.flushSupervisor(supervisorSessionId);
    }, this.coalesceMs);
    timer.unref();
    this.flushTimers.set(supervisorSessionId, timer);
  }

  private async readDigestSafe(sessionId: string): Promise<string | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new PierError('digest_timeout', '摘要读取超时。', 504)),
        DIGEST_READ_TIMEOUT_MS,
      );
    });
    try {
      const detail = await Promise.race([this.host.readSession(sessionId, 1), timeout]);
      return extractMentionDigest(detail);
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

  async flushSupervisor(supervisorSessionId: string): Promise<void> {
    if (this.closed || this.flushing.has(supervisorSessionId)) return;
    const pending = this.store.listDelegations({
      supervisorSessionId,
      onlyPendingCallbacks: true,
    });
    if (!pending.length) return;

    this.flushing.add(supervisorSessionId);
    try {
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
      const cachedState = this.activityBySession.get(supervisorSessionId);
      const liveState = liveSupervisor?.activity.state;
      const supervisorState = liveState && liveState !== 'unknown' ? liveState : cachedState;
      // Never interrupt a supervisor that is currently running or awaiting approval (e.g. chatting with human).
      if (supervisorState === 'running' || supervisorState === 'waiting-approval') {
        return;
      }

      // Re-read pending delegations inside the lock in case one was paused/cancelled while reading catalog.
      const batch = this.store.listDelegations({
        supervisorSessionId,
        onlyPendingCallbacks: true,
      });
      if (!batch.length) return;

      const digests = await Promise.all(batch.map((d) => this.readDigestSafe(d.childSessionId)));
      if (this.closed) return;
      // A human may have intervened or accepted the task during the native reads.
      // Consume only the still-pending events before sending the coalesced callback.
      const items: MatterCallbackEventItem[] = [];
      for (const [index, original] of batch.entries()) {
        const delegation = this.store.getDelegation(original.id);
        if (!delegation?.pendingCallback || delegation.supervisorSessionId !== supervisorSessionId)
          continue;
        const { childSessionId, matterId } = delegation;
        const digest = digests[index];
        if (digest) this.store.recordSessionDigest(childSessionId, digest);
        this.store.transitionDelegation(delegation.id, {
          pendingCallback: false,
          lastSummary: digest,
        });
        items.push({
          delegationId: delegation.id,
          childSessionId,
          childTitle: sessionsById.get(childSessionId)?.title || childSessionId,
          matterId,
          matterTitle: this.store.requireMatter(matterId).title,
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
        this.activityBySession.set(supervisorSessionId, 'running');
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
        this.host.log('warn', 'pier.matters.supervisor_wake_failed', {
          supervisorSessionId,
          code,
        });
        for (const item of items) {
          const escalated = this.store.transitionDelegation(item.delegationId, {
            status: 'needs-human',
            pendingCallback: false,
            escalation: {
              reason: `无法自动唤醒主控会话进行验收（${code}），请人工查看子会话结果。`,
              raisedBy: 'system',
              raisedAt: new Date().toISOString(),
            },
          });
          if (escalated) this.emitDelegationEscalated(escalated);
        }
      }
      this.host.notifyWorkspaceChange();
    } finally {
      this.flushing.delete(supervisorSessionId);
    }
  }
}
