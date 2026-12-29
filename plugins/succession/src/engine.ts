import { randomUUID } from 'node:crypto';
import { PierError, isPierTurnTerminal, type Activity, type PierEvent } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  SessionSuccessionCandidate,
  SessionSuccessionTargetOverride,
} from '@ai-pier/core/plugin';
import {
  assessCandidateForPolicy,
  clearProposalSchedule,
  emitRetirementRemindedEvent,
  evaluateSessionFailureBackoff,
  readSessionActivityMap,
  readSessionUpdatedAtMap,
  recoverStuckExecutingProposals,
  resolveCandidateIdentity,
  reviewProposalSchedule,
} from './engine-backoff.ts';
import { executeSuccessionProposal } from './engine-executor.ts';
import { FallbackHealthCollector } from './health-fallback.ts';
import type {
  SuccessionPluginOptions,
  SuccessionPolicy,
  SuccessionPolicyPatch,
  SuccessionProposal,
  TriggerSuccessionInput,
} from './model.ts';
import type { SuccessionStoreLike } from './store-types.ts';
import { evaluateAutoCutoverGate } from './strategy.ts';

export { resolveCandidateIdentity };

const DEFAULT_SWEEP_INTERVAL_MS = 60_000;
const MIN_TIMER_DELAY_MS = 25;
const FAILURE_BACKOFF_LOOKBACK = 20;

export class SuccessionEngine {
  private readonly store: SuccessionStoreLike;
  private readonly host: PierPluginServerHost;
  private readonly now: () => number;
  private readonly sweepIntervalMs: number;
  private readonly lastActivityAt = new Map<string, number>();
  private readonly activityBySession = new Map<string, Activity>();
  private readonly fallbackHealth = new FallbackHealthCollector();
  private readonly executingIds = new Set<string>();
  private nextTimer: NodeJS.Timeout | null = null;
  private nextTimerDueAt: number | null = null;
  private sweepTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    store: SuccessionStoreLike,
    host: PierPluginServerHost,
    options: SuccessionPluginOptions = {},
  ) {
    this.store = store;
    this.host = host;
    this.now = options.now ?? (() => Date.now());
    this.sweepIntervalMs = options.sweepIntervalMs ?? DEFAULT_SWEEP_INTERVAL_MS;
  }

  async start(): Promise<void> {
    if (this.closed) return;
    // Recover any interrupted 'executing' proposals idempotently via their persisted executionRequestId.
    await recoverStuckExecutingProposals({
      store: this.store,
      host: this.host,
      now: this.now,
      isClosed: () => this.closed,
    });
    if (this.closed) return;
    await this.armNextTimer();
    if (this.sweepIntervalMs > 0) {
      this.sweepTimer = setInterval(() => {
        void this.evaluateAllCandidates().catch((error) => {
          if (!this.closed) {
            this.host.log('warn', 'pier.succession.sweep_failed', {
              code: error instanceof PierError ? error.code : 'sweep_failed',
            });
          }
        });
      }, this.sweepIntervalMs);
      this.sweepTimer.unref();
    }
  }

  close(): void {
    this.closed = true;
    this.clearNextTimer();
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = null;
    }
    this.lastActivityAt.clear();
    this.activityBySession.clear();
    this.fallbackHealth.clear();
  }

  private clearNextTimer(): void {
    if (this.nextTimer) {
      clearTimeout(this.nextTimer);
      this.nextTimer = null;
      this.nextTimerDueAt = null;
    }
  }

  private scheduleTimerAt(dueAtMs: number): void {
    if (this.closed) return;
    const delayMs = Math.max(MIN_TIMER_DELAY_MS, dueAtMs - this.now());
    if (this.nextTimer && this.nextTimerDueAt !== null && this.nextTimerDueAt <= dueAtMs) {
      return;
    }
    this.clearNextTimer();
    this.nextTimerDueAt = dueAtMs;
    this.nextTimer = setTimeout(() => {
      this.nextTimer = null;
      this.nextTimerDueAt = null;
      void this.processDueProposals().catch((error) => {
        if (!this.closed) {
          this.host.log('warn', 'pier.succession.due_check_failed', {
            code: error instanceof PierError ? error.code : 'due_check_failed',
          });
        }
      });
    }, delayMs);
    this.nextTimer.unref();
  }

  async armNextTimer(): Promise<void> {
    if (this.closed) return;
    const open = await this.store.listProposals({ statuses: ['reminded', 'snoozed'] });
    if (open.length === 0) {
      this.clearNextTimer();
      return;
    }
    let earliest = Number.POSITIVE_INFINITY;
    for (const p of open) {
      const targetIso = p.status === 'snoozed' ? p.snoozedUntil : p.autoExecuteAt;
      if (!targetIso) continue;
      const ms = Date.parse(targetIso);
      if (!Number.isNaN(ms) && ms < earliest) earliest = ms;
    }
    if (Number.isFinite(earliest)) {
      this.clearNextTimer();
      this.scheduleTimerAt(earliest);
    } else {
      this.clearNextTimer();
    }
  }

  handleHumanSend(sessionId: string): void {
    if (this.closed) return;
    this.lastActivityAt.set(sessionId, this.now());
    this.fallbackHealth.invalidate(sessionId);
  }

  handleEvent(event: PierEvent): void {
    if (this.closed) return;
    const sid = event.sessionId;
    if (!sid) return;
    if (event.activity) {
      this.activityBySession.set(sid, event.activity);
    }
    if (
      event.type === 'turn.started' ||
      isPierTurnTerminal(event.type) ||
      event.type === 'message.added'
    ) {
      this.lastActivityAt.set(sid, this.now());
      this.fallbackHealth.invalidate(sid);
    }
    if (isPierTurnTerminal(event.type) || event.activity?.state === 'idle') {
      void this.evaluateSession(sid).catch((error) => {
        if (!this.closed) {
          this.host.log('warn', 'pier.succession.evaluate_session_failed', {
            sessionId: sid,
            code: error instanceof PierError ? error.code : 'evaluate_failed',
          });
        }
      });
    }
  }

  async getPolicy(): Promise<SuccessionPolicy> {
    return this.store.getPolicy();
  }

  async updatePolicy(patch: SuccessionPolicyPatch): Promise<SuccessionPolicy> {
    const next = await this.store.updatePolicy(patch);
    const open = await this.store.listProposals({ statuses: ['reminded', 'snoozed'] });
    for (const proposal of open) {
      await reviewProposalSchedule({
        store: this.store,
        host: this.host,
        proposal,
        policy: next,
        nowMs: this.now(),
      });
    }
    this.host.notifyWorkspaceChange();
    await this.armNextTimer();
    return next;
  }

  async evaluateAllCandidates(): Promise<SuccessionProposal[]> {
    if (this.closed) return [];
    const candidates = (await this.host.listSuccessionCandidates?.()) ?? [];
    const updatedAtBySession =
      candidates.length > 0 ? await readSessionUpdatedAtMap(this.host) : undefined;
    const created: SuccessionProposal[] = [];
    for (const candidate of candidates) {
      if (this.closed) break;
      const proposal = await this.evaluateCandidate(
        candidate,
        updatedAtBySession?.get(candidate.sessionId),
      );
      if (proposal) created.push(proposal);
    }
    await this.armNextTimer();
    return created;
  }

  async evaluateSession(sessionId: string): Promise<SuccessionProposal | undefined> {
    if (this.closed) return undefined;
    const candidates = (await this.host.listSuccessionCandidates?.()) ?? [];
    const candidate = candidates.find((c) => c.sessionId === sessionId);
    if (!candidate) return undefined;
    const proposal = await this.evaluateCandidate(candidate);
    if (proposal) await this.armNextTimer();
    return proposal;
  }

  private async evaluateCandidate(
    candidate: SessionSuccessionCandidate,
    knownUpdatedAt?: string,
  ): Promise<SuccessionProposal | undefined> {
    const policy = await this.store.getPolicy();
    const nowMs = this.now();
    const assessment = await assessCandidateForPolicy({
      host: this.host,
      fallbackHealth: this.fallbackHealth,
      candidate,
      policy,
      nowMs,
      knownUpdatedAt,
    });
    const existing = await this.store.getActiveProposalForSession(candidate.sessionId);
    if (existing?.status === 'executing') return undefined;
    const health = assessment?.health;
    const healthSnapshot =
      health && existing?.healthSnapshot?.externalInputObserved
        ? { ...health, externalInputObserved: true }
        : health;
    if (!assessment?.evaluation.shouldPropose) {
      // A later policy edit must not restart the countdown from stale evidence.
      if (existing) await clearProposalSchedule(this.store, existing, nowMs, healthSnapshot);
      return undefined;
    }
    const { resolved, evaluation } = assessment;
    const nowIso = new Date(nowMs).toISOString();
    const autoExecuteAt =
      resolved.mode === 'auto' && policy.autoEnabled
        ? new Date(nowMs + resolved.graceMinutes * 60_000).toISOString()
        : null;

    if (existing) {
      const reopen = existing.status === 'snoozed';
      if (reopen && existing.snoozedUntil && Date.parse(existing.snoozedUntil) > nowMs) {
        return undefined;
      }
      const updated = await this.store.updateProposal(existing.id, {
        ...(reopen && { status: 'reminded', snoozedUntil: null }),
        profileId: resolved.profile.id,
        profileMode: resolved.mode,
        calibrationStatus: resolved.calibrationStatus,
        autoExecuteAt:
          !reopen && autoExecuteAt ? (existing.autoExecuteAt ?? autoExecuteAt) : autoExecuteAt,
        triggeredReasons: evaluation.reasons,
        healthSnapshot,
        updatedAt: nowIso,
      });
      if (reopen && updated) {
        emitRetirementRemindedEvent(this.host, updated);
        this.host.notifyWorkspaceChange();
        return updated;
      }
      return undefined;
    }

    // Do not spam a new proposal if the user already explicitly skipped this session recently.
    const recentSkipped = await this.store.listProposals({
      sessionId: candidate.sessionId,
      statuses: ['skipped'],
      limit: 1,
    });
    if (recentSkipped.length > 0) return undefined;

    // Respect persistent failure backoff so a failed cutover stays visible in the UI
    // instead of being overwritten 1 minute later by a fresh `reminded` proposal loop.
    const recentForSession = await this.store.listProposals({
      sessionId: candidate.sessionId,
      limit: FAILURE_BACKOFF_LOOKBACK,
    });
    const backoff = evaluateSessionFailureBackoff(recentForSession, nowMs);
    if (backoff?.active) return undefined;

    const proposal = await this.store.createProposal({
      id: randomUUID(),
      sessionId: candidate.sessionId,
      groupId: candidate.groupId,
      groupTitle: candidate.groupTitle,
      ...(candidate.ownerId && { ownerId: candidate.ownerId }),
      reason: 'auto_retirement',
      profileId: resolved.profile.id,
      profileMode: resolved.mode,
      calibrationStatus: resolved.calibrationStatus,
      triggeredReasons: evaluation.reasons,
      healthSnapshot,
      remindedAt: nowIso,
      autoExecuteAt,
      executionRequestId: randomUUID(),
      createdAt: nowIso,
    });
    emitRetirementRemindedEvent(this.host, proposal);
    this.host.notifyWorkspaceChange();
    return proposal;
  }

  async processDueProposals(): Promise<void> {
    if (this.closed) return;
    const nowMs = this.now();
    const open = await this.store.listProposals({ statuses: ['reminded', 'snoozed'] });
    if (open.length === 0) {
      this.clearNextTimer();
      return;
    }

    const policy = await this.store.getPolicy();
    const candidates = (await this.host.listSuccessionCandidates?.()) ?? [];
    const candidateBySession = new Map(candidates.map((c) => [c.sessionId, c]));
    let sessionsById: Map<string, Activity> | undefined;

    let earliestNext = Number.POSITIVE_INFINITY;

    for (const proposal of open) {
      if (this.closed) return;
      if (proposal.status === 'snoozed') {
        if (!proposal.snoozedUntil) continue;
        const untilMs = Date.parse(proposal.snoozedUntil);
        if (!Number.isNaN(untilMs) && untilMs > nowMs) {
          if (untilMs < earliestNext) earliestNext = untilMs;
          continue;
        }
        // Snooze window expired: re-evaluate candidate.
        const candidate = candidateBySession.get(proposal.sessionId);
        if (!candidate) {
          const nowIso = new Date(nowMs).toISOString();
          await this.store.updateProposal(proposal.id, {
            status: 'cancelled',
            updatedAt: nowIso,
          });
          continue;
        }
        await this.evaluateCandidate(candidate);
        continue;
      }

      // remind_only proposals have autoExecuteAt === null and must NEVER auto-execute unattended.
      if (!proposal.autoExecuteAt) continue;

      const dueMs = Date.parse(proposal.autoExecuteAt);
      if (!Number.isNaN(dueMs) && dueMs > nowMs) {
        if (dueMs < earliestNext) earliestNext = dueMs;
        continue;
      }

      const candidate = candidateBySession.get(proposal.sessionId);
      if (!candidate) {
        const nowIso = new Date(nowMs).toISOString();
        await this.store.updateProposal(proposal.id, {
          status: 'cancelled',
          updatedAt: nowIso,
          completedAt: nowIso,
        });
        continue;
      }

      const schedule = await reviewProposalSchedule({
        store: this.store,
        host: this.host,
        proposal,
        policy,
        nowMs,
      });
      if (!schedule) continue;
      const { resolved, isDailyRollover } = schedule;

      if (!sessionsById) {
        sessionsById = await readSessionActivityMap(this.host);
      }
      const activity =
        sessionsById.get(proposal.sessionId) ?? this.activityBySession.get(proposal.sessionId);
      const gate = evaluateAutoCutoverGate({
        policy,
        candidate,
        activity,
        lastActivityAtMs: this.lastActivityAt.get(proposal.sessionId),
        nowMs,
        profileMode: resolved.mode,
        quietWindowMinutes: resolved.quietWindowMinutes,
        isDailyRollover,
        ...(resolved.dailyRollover && { dailyIdleMinutes: resolved.dailyRollover.idleMinutes }),
      });

      if (!gate.allowed) {
        if (gate.retryAfterMs !== undefined) {
          const retryAt = nowMs + gate.retryAfterMs;
          if (retryAt < earliestNext) earliestNext = retryAt;
        }
        continue;
      }

      await this.executeProposalInternal(proposal, {
        distillBeforeCutover: resolved.distillBeforeCutover,
        distillTimeoutMs: policy.distillTimeoutMs,
      });
    }

    if (Number.isFinite(earliestNext)) {
      this.clearNextTimer();
      this.scheduleTimerAt(earliestNext);
    } else {
      await this.armNextTimer();
    }
  }

  async executeProposalNow(
    proposalId: string,
    opts?: {
      note?: string;
      distillBeforeCutover?: boolean;
      targetOverride?: SessionSuccessionTargetOverride;
      request?: unknown;
    },
  ): Promise<SuccessionProposal> {
    const existing = await this.store.getProposal(proposalId);
    if (!existing) {
      throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
    }
    if (existing.status === 'completed') return existing;
    const policy = await this.store.getPolicy();
    return this.executeProposalInternal(existing, {
      note: opts?.note,
      distillBeforeCutover: opts?.distillBeforeCutover ?? policy.distillBeforeCutover,
      distillTimeoutMs: policy.distillTimeoutMs,
      targetOverride: opts?.targetOverride,
      request: opts?.request,
    });
  }

  async triggerSessionSuccession(
    sessionId: string,
    input: TriggerSuccessionInput = {},
    request?: unknown,
  ): Promise<SuccessionProposal> {
    const policy = await this.store.getPolicy();
    const candidates = (await this.host.listSuccessionCandidates?.()) ?? [];
    const candidate = candidates.find(
      (c) => c.sessionId === sessionId && (!input.groupId || c.groupId === input.groupId),
    );
    if (!candidate) {
      throw new PierError(
        'succession_candidate_not_found',
        `会话 ${sessionId} 当前不是可换代的活跃主控会话。`,
        404,
      );
    }
    const nowIso = new Date(this.now()).toISOString();
    const existing = await this.store.getActiveProposalForSession(sessionId);
    const proposal =
      existing ??
      (await this.store.createProposal({
        id: randomUUID(),
        sessionId: candidate.sessionId,
        groupId: candidate.groupId,
        groupTitle: candidate.groupTitle,
        ...(candidate.ownerId && { ownerId: candidate.ownerId }),
        reason: 'manual',
        triggeredReasons: ['用户主动触发主控换代交接'],
        healthSnapshot: await this.fallbackHealth.collect(this.host, sessionId, this.now()),
        remindedAt: nowIso,
        autoExecuteAt: nowIso,
        executionRequestId: randomUUID(),
        createdAt: nowIso,
      }));

    return this.executeProposalInternal(proposal, {
      note: input.note,
      distillBeforeCutover: input.distillBeforeCutover ?? policy.distillBeforeCutover,
      distillTimeoutMs: policy.distillTimeoutMs,
      targetOverride: input.targetOverride,
      request,
    });
  }

  async snoozeProposal(proposalId: string, minutes?: number): Promise<SuccessionProposal> {
    const existing = await this.store.getProposal(proposalId);
    if (!existing) {
      throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
    }
    if (existing.status !== 'reminded' && existing.status !== 'snoozed') {
      throw new PierError(
        'invalid_proposal_state',
        `当前提案状态为 ${existing.status}，无法暂缓。`,
        409,
      );
    }
    const policy = await this.store.getPolicy();
    const durationMin = minutes ?? policy.snoozeDefaultMinutes;
    const nowMs = this.now();
    const untilIso = new Date(nowMs + durationMin * 60_000).toISOString();
    const updated = await this.store.updateProposal(proposalId, {
      status: 'snoozed',
      snoozedUntil: untilIso,
      autoExecuteAt: existing.autoExecuteAt ? untilIso : null,
      updatedAt: new Date(nowMs).toISOString(),
    });
    if (!updated) throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
    this.host.notifyWorkspaceChange();
    await this.armNextTimer();
    return updated;
  }

  async skipProposal(proposalId: string): Promise<SuccessionProposal> {
    const existing = await this.store.getProposal(proposalId);
    if (!existing) {
      throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
    }
    if (existing.status === 'completed' || existing.status === 'executing') {
      throw new PierError(
        'invalid_proposal_state',
        `当前提案状态为 ${existing.status}，无法跳过。`,
        409,
      );
    }
    const nowIso = new Date(this.now()).toISOString();
    const updated = await this.store.updateProposal(proposalId, {
      status: 'skipped',
      updatedAt: nowIso,
      completedAt: nowIso,
    });
    if (!updated) throw new PierError('proposal_not_found', '未找到指定的换代提案。', 404);
    this.host.notifyWorkspaceChange();
    await this.armNextTimer();
    return updated;
  }

  private executeProposalInternal(
    proposal: SuccessionProposal,
    opts: {
      note?: string;
      distillBeforeCutover: boolean;
      distillTimeoutMs: number;
      targetOverride?: SessionSuccessionTargetOverride;
      request?: unknown;
    },
  ): Promise<SuccessionProposal> {
    return executeSuccessionProposal(
      {
        store: this.store,
        host: this.host,
        now: this.now,
        executingIds: this.executingIds,
        armNextTimer: () => this.armNextTimer(),
      },
      proposal,
      opts,
    );
  }
}
