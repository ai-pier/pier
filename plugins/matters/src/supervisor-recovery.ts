import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/runtime';
import { callback, isRecoverableSupervisorUnavailable } from './callback-state.ts';
import type { MatterDelegation } from './model.ts';
import type { MattersStoreLike } from './store-types.ts';

const DEFAULT_SUPERVISOR_RECOVERY_SWEEP_MS = 30_000;

export interface SupervisorRecoveryOptions {
  stopped(): boolean;
  scheduleImmediate(supervisorSessionId: string): void;
  sweepIntervalMs?: number;
}

/**
 * Auto-heals delegations that were escalated to `needs-human` solely because
 * their supervisor was transiently unavailable (`phase === 'supervisor_unavailable'`).
 *
 * Persistence-backed: always queries durable storage so fresh daemon instances
 * after a restart can recover escalated delegations as soon as the supervisor
 * reports `access.mode === 'reply'` and online status.
 */
export class SupervisorRecovery {
  private readonly store: MattersStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly options: SupervisorRecoveryOptions;
  private readonly sweepIntervalMs: number;
  private readonly recovering = new Set<string>();
  private readonly recheck = new Set<string>();
  private sweepTimer: NodeJS.Timeout | null = null;
  private armPending = false;

  constructor(
    store: MattersStoreLike,
    host: PierPluginServerHost,
    options: SupervisorRecoveryOptions,
  ) {
    this.store = store;
    this.host = host;
    this.options = options;
    this.sweepIntervalMs = Math.max(
      50,
      options.sweepIntervalMs ?? DEFAULT_SUPERVISOR_RECOVERY_SWEEP_MS,
    );
  }

  close(): void {
    this.clearSweepTimer();
    this.armPending = false;
    this.recovering.clear();
    this.recheck.clear();
  }

  hasSweepTimer(): boolean {
    return this.sweepTimer !== null;
  }

  private clearSweepTimer(): void {
    if (this.sweepTimer) {
      clearTimeout(this.sweepTimer);
      this.sweepTimer = null;
    }
  }

  /**
   * Schedule a single low-frequency sweep timer ONLY when at least one
   * recoverable `needs-human` delegation exists in durable storage.
   */
  arm(): void {
    if (this.options.stopped() || this.armPending) return;
    this.armPending = true;
    queueMicrotask(() => {
      this.armPending = false;
      if (this.options.stopped()) return;
      void this.syncSweepTimer().catch((error) => {
        if (!this.options.stopped()) {
          this.host.log('warn', 'pier.matters.supervisor_recovery_arm_failed', {
            code: error instanceof PierError ? error.code : 'recovery_arm_failed',
          });
        }
      });
    });
  }

  private async syncSweepTimer(): Promise<void> {
    if (this.options.stopped()) {
      this.clearSweepTimer();
      return;
    }
    const recoverable = await this.listRecoverable();
    if (this.options.stopped()) {
      this.clearSweepTimer();
      return;
    }
    if (recoverable.length === 0) {
      this.clearSweepTimer();
      return;
    }
    if (this.sweepTimer) return;
    this.sweepTimer = setTimeout(() => {
      this.sweepTimer = null;
      void this.recoverAll().catch((error) => {
        if (!this.options.stopped()) {
          this.host.log('warn', 'pier.matters.supervisor_recovery_sweep_failed', {
            code: error instanceof PierError ? error.code : 'recovery_sweep_failed',
          });
        }
      });
    }, this.sweepIntervalMs);
    this.sweepTimer.unref();
  }

  private async listRecoverable(supervisorSessionId?: string): Promise<MatterDelegation[]> {
    const escalated = await this.store.listDelegations({
      ...(supervisorSessionId !== undefined && { supervisorSessionId }),
      statuses: ['needs-human'],
    });
    return escalated.filter(isRecoverableSupervisorUnavailable);
  }

  private async isSupervisorWritable(supervisorSessionId: string): Promise<boolean> {
    if (this.options.stopped()) return false;
    try {
      const detail = await this.host.readSession(supervisorSessionId, 1);
      if (!detail) return false;
      if (detail.access.mode !== 'reply') return false;
      if (detail.session.device && detail.session.device.online === false) return false;
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Check all persisted recoverable delegations across all supervisors.
   * Called on engine startup (`recoverCallbacks`), `device.online`, and sweep timer.
   */
  async recoverAll(): Promise<number> {
    if (this.options.stopped()) return 0;
    const recoverable = await this.listRecoverable();
    if (!recoverable.length) {
      this.clearSweepTimer();
      return 0;
    }
    const supervisors = new Set(recoverable.map((d) => d.supervisorSessionId));
    let totalRecovered = 0;
    for (const supervisor of supervisors) {
      if (this.options.stopped()) break;
      totalRecovered += await this.tryRecoverSupervisor(supervisor);
    }
    await this.syncSweepTimer();
    return totalRecovered;
  }

  /**
   * Verify a specific supervisor is writable (`access.mode === 'reply'` & online)
   * and atomically restore its transiently escalated delegations back to their
   * pre-escalation status (`reviewing` / `waiting-approval`) for immediate redelivery.
   */
  async tryRecoverSupervisor(supervisorSessionId: string): Promise<number> {
    if (this.options.stopped()) return 0;
    if (this.recovering.has(supervisorSessionId)) {
      this.recheck.add(supervisorSessionId);
      return 0;
    }
    this.recovering.add(supervisorSessionId);
    let recoveredCount = 0;
    try {
      const candidates = await this.listRecoverable(supervisorSessionId);
      if (!candidates.length || this.options.stopped()) return 0;
      const writable = await this.isSupervisorWritable(supervisorSessionId);
      if (!writable || this.options.stopped()) {
        this.arm();
        return 0;
      }
      for (const d of candidates) {
        if (this.options.stopped()) break;
        const delivery = callback(d).delivery;
        const resumeStatus = delivery?.resumeStatus;
        if (!resumeStatus) continue;
        const updated = await this.store.transitionDelegation(d.id, {
          expected: d,
          status: resumeStatus,
          escalation: null,
          pendingCallback: true,
        });
        if (!updated) continue;
        recoveredCount += 1;
        this.host.log('info', 'pier.matters.supervisor_callback_auto_recovered', {
          delegationId: updated.id,
          supervisorSessionId,
          restoredStatus: updated.status,
          previousCode: delivery.recoverableCode,
          previousRequestId: delivery.requestId,
        });
      }
      if (recoveredCount > 0 && !this.options.stopped()) {
        this.host.notifyWorkspaceChange();
        this.options.scheduleImmediate(supervisorSessionId);
      }
      await this.syncSweepTimer();
      return recoveredCount;
    } finally {
      this.recovering.delete(supervisorSessionId);
      if (this.recheck.delete(supervisorSessionId) && !this.options.stopped()) {
        void this.tryRecoverSupervisor(supervisorSessionId).catch((error) => {
          if (!this.options.stopped()) {
            this.host.log('warn', 'pier.matters.supervisor_recovery_recheck_failed', {
              supervisorSessionId,
              code: error instanceof PierError ? error.code : 'recovery_recheck_failed',
            });
          }
        });
      }
    }
  }
}
