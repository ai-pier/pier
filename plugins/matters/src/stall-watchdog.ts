import { randomUUID } from 'node:crypto';
import {
  PierError,
  extractMentionDigest,
  type Activity,
  type Detail,
  type Session,
} from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { waitingOnActors } from './child-round.ts';
import { emitTransition } from './events.ts';
import { formatMatterCallbackEnvelope, resolveSupervisorHasMcp } from './callback-envelope.ts';
import type { Matter, MatterDelegation } from './model.ts';
import {
  advanceStallProgress,
  formatStallDuration,
  inspectSubstantiveProgress,
  resolveEffectiveEscalationAlerts,
  resolveEffectiveStallTimeoutMs,
  type DelegationStallWatchdogState,
} from './stall-watchdog-model.ts';
import type { MattersStoreLike } from './store-types.ts';

export * from './stall-watchdog-model.ts';

export interface StallWatchdogOptions {
  readSession(sessionId: string, recentTurns?: number): Promise<Detail | undefined>;
  getActivity(sessionId: string): Activity | undefined;
  scheduleSupervisorFlush(supervisorSessionId: string, opts?: { urgent?: boolean }): void;
  onSystemEscalated?(delegation: MatterDelegation): void;
  stopped(): boolean;
  defaultEscalationAlerts?: number;
  now?: () => number;
}

export class StallWatchdog {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: StallWatchdogOptions;
  private timer: NodeJS.Timeout | null = null;
  private timerDueAt: number | null = null;
  private armPending = false;
  private checking = false;
  private recheckRequested = false;

  constructor(store: MattersStoreLike, host: PierPluginServerHost, options: StallWatchdogOptions) {
    this.store = store;
    this.host = host;
    this.options = options;
  }

  private nowMs(): number {
    return this.options.now ? this.options.now() : Date.now();
  }

  hasScheduledTimer(): boolean {
    return this.timer !== null;
  }

  close(): void {
    this.clearTimer();
    this.armPending = false;
    this.recheckRequested = false;
  }

  private clearTimer(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.timerDueAt = null;
    }
  }

  private scheduleAt(dueAt: number): void {
    if (this.options.stopped()) {
      this.clearTimer();
      return;
    }
    const delayMs = Math.max(10, dueAt - this.nowMs());
    if (this.timer && this.timerDueAt !== null && this.timerDueAt <= dueAt) {
      return;
    }
    this.clearTimer();
    this.timerDueAt = dueAt;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.timerDueAt = null;
      void this.checkDueNow();
    }, delayMs);
    this.timer.unref();
  }

  /**
   * Re-evaluate active watched delegations and set at most ONE timer for the earliest deadline.
   * When no active delegation enables the watchdog, zero timers remain scheduled.
   */
  arm(): void {
    if (this.options.stopped()) return;
    if (this.checking) {
      this.recheckRequested = true;
      return;
    }
    if (this.armPending) return;
    this.armPending = true;
    queueMicrotask(() => {
      this.armPending = false;
      if (this.options.stopped()) return;
      void this.computeNextDeadline().catch((error) => {
        if (!this.options.stopped()) {
          this.host.log('warn', 'pier.matters.stall_watchdog_arm_failed', {
            code: error instanceof PierError ? error.code : 'watchdog_arm_failed',
          });
        }
      });
    });
  }

  private async computeNextDeadline(): Promise<void> {
    if (this.options.stopped() || this.checking) return;
    const active = await this.store.listDelegations({ statuses: ['active'] });
    if (this.options.stopped()) return;
    if (active.length === 0) {
      this.clearTimer();
      return;
    }
    const mattersById = new Map<string, Matter>();
    let earliestDueAt = Number.POSITIVE_INFINITY;
    const now = this.nowMs();

    for (const delegation of active) {
      let matter = mattersById.get(delegation.matterId);
      if (!matter) {
        const loaded = await this.store.getMatter(delegation.matterId);
        if (loaded) {
          matter = loaded;
          mattersById.set(loaded.id, loaded);
        }
      }
      if (this.options.stopped()) return;
      const timeoutMs = resolveEffectiveStallTimeoutMs(delegation, matter);
      if (timeoutMs <= 0) continue;
      const escalationAlerts = resolveEffectiveEscalationAlerts(
        matter,
        this.options.defaultEscalationAlerts,
      );
      const alertCount = delegation.stallWatchdog?.alertCount ?? 0;
      if (escalationAlerts === 0 && alertCount >= 1) continue;
      const anchorIso =
        delegation.stallWatchdog?.lastAlertAt ??
        delegation.stallWatchdog?.lastProgressAt ??
        delegation.createdAt;
      const anchorMs = Date.parse(anchorIso);
      const safeAnchor = Number.isNaN(anchorMs) ? now : anchorMs;
      const dueAt = safeAnchor + timeoutMs;
      if (dueAt < earliestDueAt) earliestDueAt = dueAt;
    }

    if (!Number.isFinite(earliestDueAt)) {
      this.clearTimer();
      return;
    }
    this.clearTimer();
    this.scheduleAt(earliestDueAt);
  }

  /**
   * Evaluate all active watched delegations whose deadline has elapsed.
   * Safe for concurrent/repeated invocations and process restarts.
   */
  async checkDueNow(): Promise<void> {
    if (this.options.stopped()) return;
    if (this.checking) {
      this.recheckRequested = true;
      return;
    }
    this.checking = true;
    try {
      const active = await this.store.listDelegations({ statuses: ['active'] });
      if (this.options.stopped()) return;
      if (active.length === 0) {
        this.clearTimer();
        return;
      }

      const mattersById = new Map<string, Matter>();
      let sessionsById: Map<string, Session> | undefined;
      let earliestNextDue = Number.POSITIVE_INFINITY;

      for (const delegation of active) {
        if (this.options.stopped()) return;
        let matter = mattersById.get(delegation.matterId);
        if (!matter) {
          const loaded = await this.store.getMatter(delegation.matterId);
          if (!loaded) continue;
          matter = loaded;
          mattersById.set(loaded.id, loaded);
        }
        const timeoutMs = resolveEffectiveStallTimeoutMs(delegation, matter);
        if (timeoutMs <= 0) continue;
        const escalationAlerts = resolveEffectiveEscalationAlerts(
          matter,
          this.options.defaultEscalationAlerts,
        );
        const currentCount = delegation.stallWatchdog?.alertCount ?? 0;
        if (escalationAlerts === 0 && currentCount >= 1) continue;

        const now = this.nowMs();
        const lastProgressAt = delegation.stallWatchdog?.lastProgressAt ?? delegation.createdAt;
        const anchorIso = delegation.stallWatchdog?.lastAlertAt ?? lastProgressAt;
        const anchorMs = Date.parse(anchorIso);
        const safeAnchor = Number.isNaN(anchorMs) ? now : anchorMs;
        const dueAt = safeAnchor + timeoutMs;

        if (dueAt > now) {
          if (dueAt < earliestNextDue) earliestNextDue = dueAt;
          continue;
        }

        const cachedActivity = this.options.getActivity(delegation.childSessionId);
        if (
          cachedActivity?.state === 'waiting-approval' ||
          cachedActivity?.state === 'waiting-input' ||
          waitingOnActors(cachedActivity)
        ) {
          const deferUntil = now + timeoutMs;
          if (deferUntil < earliestNextDue) earliestNextDue = deferUntil;
          continue;
        }

        const detail = await this.options.readSession(delegation.childSessionId, 4);
        if (this.options.stopped()) return;
        const liveActivity = detail?.session.activity ?? cachedActivity;
        if (
          liveActivity?.state === 'waiting-approval' ||
          liveActivity?.state === 'waiting-input' ||
          waitingOnActors(liveActivity)
        ) {
          const deferUntil = now + timeoutMs;
          if (deferUntil < earliestNextDue) earliestNextDue = deferUntil;
          continue;
        }

        const progress = inspectSubstantiveProgress(detail, delegation.stallWatchdog);
        if (progress.advanced) {
          const progressIso = progress.at ?? new Date(now).toISOString();
          const progressMs = Date.parse(progressIso);
          const effectiveProgressIso =
            !Number.isNaN(progressMs) && progressMs <= now
              ? progressIso
              : new Date(now).toISOString();
          await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            progressOnly: true,
            stallWatchdog: advanceStallProgress(
              delegation.stallWatchdog,
              effectiveProgressIso,
              'reply',
              { replyId: progress.replyId, replyLen: progress.replyLen },
            ),
          });
          const refreshedDue = Math.max(
            now + Math.min(timeoutMs, 1000),
            (Number.isNaN(progressMs) ? now : progressMs) + timeoutMs,
          );
          if (refreshedDue < earliestNextDue) earliestNextDue = refreshedDue;
          continue;
        }

        const nowIso = new Date(now).toISOString();
        const lastProgressMs = Date.parse(lastProgressAt);
        const stalledMs = Math.max(
          timeoutMs,
          Number.isNaN(lastProgressMs) ? timeoutMs : now - lastProgressMs,
        );
        const nextAlertCount = currentCount + 1;
        const dedupeKey = `${lastProgressAt}:${nextAlertCount}`;
        if (delegation.stallWatchdog?.dedupeKey === dedupeKey) {
          const nextDue = now + timeoutMs;
          if (nextDue < earliestNextDue) earliestNextDue = nextDue;
          continue;
        }

        const nextState: DelegationStallWatchdogState = {
          lastProgressAt,
          ...(delegation.stallWatchdog?.lastProgressKind && {
            lastProgressKind: delegation.stallWatchdog.lastProgressKind,
          }),
          ...(progress.replyId !== undefined
            ? { lastSubstantiveReplyId: progress.replyId }
            : delegation.stallWatchdog?.lastSubstantiveReplyId !== undefined
              ? { lastSubstantiveReplyId: delegation.stallWatchdog.lastSubstantiveReplyId }
              : {}),
          ...(progress.replyLen !== undefined
            ? { lastSubstantiveReplyLen: progress.replyLen }
            : delegation.stallWatchdog?.lastSubstantiveReplyLen !== undefined
              ? { lastSubstantiveReplyLen: delegation.stallWatchdog.lastSubstantiveReplyLen }
              : {}),
          alertCount: nextAlertCount,
          lastAlertAt: nowIso,
          dedupeKey,
        };

        const shouldEscalate = escalationAlerts > 0 && nextAlertCount >= escalationAlerts;
        const durationLabel = formatStallDuration(stalledMs, false);
        const lastActivityLabel = liveActivity?.state ?? delegation.lastChildActivity ?? 'unknown';

        if (shouldEscalate) {
          const reason = `子会话已持续 ${durationLabel} 无实质进展（巡检第 ${nextAlertCount} 次，最后状态 ${lastActivityLabel}），主控未在上一窗口介入，已自动升级等待人工处理。`;
          const escalated = await this.store.transitionDelegation(delegation.id, {
            expected: delegation,
            status: 'needs-human',
            pendingCallback: false,
            lastSummary: reason,
            escalation: {
              reason,
              options: [
                '查看子会话并继续放行（重置巡检计时）',
                '由主控接管或改派新子会话',
                '取消该子任务',
              ],
              raisedBy: 'system',
              raisedAt: nowIso,
            },
            bumpEscalationRevision: true,
            stallWatchdog: nextState,
          });
          if (escalated) {
            this.emitStallEvent(escalated, matter, stalledMs, nextAlertCount, true);
            await emitTransition(this.host, this.store, 'delegation.escalated', escalated);
            this.options.scheduleSupervisorFlush(escalated.supervisorSessionId, { urgent: true });
            this.options.onSystemEscalated?.(escalated);
            this.host.notifyWorkspaceChange();
          }
          continue;
        }

        // When waking supervisor, avoid interrupting an actively running/awaiting-approval supervisor turn.
        // Defer without consuming alertCount so the alert delivers cleanly once the supervisor is idle.
        if (matter.policy.autoWakeSupervisors) {
          if (!sessionsById) {
            try {
              const listed = await this.host.listSessions();
              sessionsById = new Map(listed.sessions.map((s) => [s.id, s]));
            } catch {
              sessionsById = new Map();
            }
          }
          const supActivity =
            this.options.getActivity(delegation.supervisorSessionId)?.state ??
            sessionsById.get(delegation.supervisorSessionId)?.activity.state;
          if (supActivity === 'running' || supActivity === 'waiting-approval') {
            const retryAt = now + Math.min(timeoutMs, 15_000);
            if (retryAt < earliestNextDue) earliestNextDue = retryAt;
            continue;
          }
        }

        // First persist the deduplicated alert state atomically before sending any message.
        const updated = await this.store.transitionDelegation(delegation.id, {
          expected: delegation,
          progressOnly: true,
          stallWatchdog: nextState,
        });
        if (!updated) continue;

        this.emitStallEvent(updated, matter, stalledMs, nextAlertCount, false);
        this.host.notifyWorkspaceChange();

        if (matter.policy.autoWakeSupervisors) {
          // Re-verify latest delegation supervisor & binding right before dispatch so a
          // demoted coordinator never receives a stale stall alert.
          const latestDelegation = await this.store.getDelegation(updated.id);
          if (!latestDelegation || latestDelegation.status !== 'active') continue;
          let targetSupervisor = latestDelegation.supervisorSessionId;
          const seenSupervisors = new Set<string>([targetSupervisor]);
          for (let hop = 0; hop < 8; hop++) {
            const binding = await this.store.getBinding(targetSupervisor);
            if (!binding?.handedOverTo || seenSupervisors.has(binding.handedOverTo)) break;
            seenSupervisors.add(binding.handedOverTo);
            targetSupervisor = binding.handedOverTo;
          }
          const rawDigest = detail ? extractMentionDigest(detail) : undefined;
          const digest =
            rawDigest?.trim() ||
            `已持续 ${durationLabel} 无实质进展（最后观察状态：${lastActivityLabel}）`;
          const supervisorHasMcp = await resolveSupervisorHasMcp(
            this.host,
            targetSupervisor,
            sessionsById,
          );
          const text = formatMatterCallbackEnvelope(
            [
              {
                delegationId: latestDelegation.id,
                childSessionId: latestDelegation.childSessionId,
                childTitle:
                  sessionsById?.get(latestDelegation.childSessionId)?.title ||
                  latestDelegation.childSessionId,
                matterId: matter.id,
                matterTitle: matter.title,
                goal: latestDelegation.goal,
                status: latestDelegation.status,
                autoRounds: latestDelegation.autoRounds,
                maxAutoRounds: latestDelegation.maxAutoRounds,
                digest,
                receipt: latestDelegation.receipt,
                lastChildActivity: liveActivity?.state ?? latestDelegation.lastChildActivity,
                doneWhen: latestDelegation.doneWhen,
                eventType: 'no_progress',
                stalledMs,
                stallAlertCount: nextAlertCount,
                stallEscalationAlerts: escalationAlerts,
              },
            ],
            { supervisorHasMcp },
          );
          const requestId = randomUUID();
          if (this.options.stopped() || this.host.isShuttingDown?.()) continue;
          try {
            await this.host.sendSystemMessage(targetSupervisor, text, requestId);
            this.host.log('info', 'pier.matters.stall_alert_sent', {
              delegationId: latestDelegation.id,
              supervisorSessionId: targetSupervisor,
              requestId,
              alertCount: nextAlertCount,
              stalledMs,
            });
          } catch (error) {
            this.host.log('warn', 'pier.matters.stall_alert_send_failed', {
              delegationId: latestDelegation.id,
              supervisorSessionId: targetSupervisor,
              requestId,
              code: error instanceof PierError ? error.code : 'send_failed',
            });
          }
        }

        if (escalationAlerts > 0) {
          const nextDue = now + timeoutMs;
          if (nextDue < earliestNextDue) earliestNextDue = nextDue;
        }
      }

      if (Number.isFinite(earliestNextDue)) {
        this.scheduleAt(earliestNextDue);
      } else {
        this.clearTimer();
      }
    } finally {
      this.checking = false;
      if (this.recheckRequested && !this.options.stopped()) {
        this.recheckRequested = false;
        this.arm();
      }
    }
  }

  private emitStallEvent(
    d: MatterDelegation,
    matter: Matter,
    stalledMs: number,
    alertCount: number,
    escalated: boolean,
  ): void {
    this.host.emitPluginEvent({
      type: 'delegation.stalled',
      resourceId: d.id,
      sessionId: d.childSessionId,
      ...(matter.ownerId && { ownerId: matter.ownerId }),
      payload: {
        matterId: d.matterId,
        delegationId: d.id,
        childSessionId: d.childSessionId,
        supervisorSessionId: d.supervisorSessionId,
        status: d.status,
        stalledMs,
        alertCount,
        escalated,
      },
    });
  }
}
