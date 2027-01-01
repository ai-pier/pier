import { randomUUID } from 'node:crypto';
import { nativeProviderId, PierError, type PierEvent, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionSuccessionCandidate } from '@ai-pier/core/plugin';
import {
  buildActiveExhaustionMap,
  discoverStandbyCandidates,
  extractRemainingPercent,
  resolveChannelLabel,
} from './candidates.ts';
import {
  createStandbyEngineContext,
  effectivePoolForMatter,
  isMatterInScope,
  pickNextCandidate,
  readSessionConfigSafe,
  resolveSourceTrustDomain,
  type StandbyEngineContext,
} from './engine-context.ts';
import { classifyTarget, executeStandbyHandover } from './engine-handover.ts';
import {
  executeDismissReturn,
  executeManualSwitch,
  executeReturnToOrigin,
} from './engine-switch.ts';
import {
  buildChannelKey,
  DEFAULT_MAX_STANDBY_EVENTS,
  normalizeProviderId,
  type StandbyCandidate,
  type StandbyDismissReturnInput,
  type StandbyDuty,
  type StandbyMatterOption,
  type StandbyPluginOptions,
  type StandbyPolicy,
  type StandbyPolicyPutInput,
  type StandbyReturnInput,
  type StandbyReturnResponse,
  type StandbyStatusResponse,
  type StandbySwitchInput,
  type StandbySwitchResponse,
} from './model.ts';
import type { StandbyStoreLike } from './store-types.ts';

export class StandbyEngine {
  private readonly ctx: StandbyEngineContext;
  private readonly recentExhaustionHandled = new Map<string, number>();

  constructor(
    store: StandbyStoreLike,
    host: PierPluginServerHost,
    options: StandbyPluginOptions = {},
  ) {
    this.ctx = createStandbyEngineContext({
      store,
      host,
      now: options.clock ?? Date.now,
      maxEvents: options.maxEvents ?? DEFAULT_MAX_STANDBY_EVENTS,
    });
  }

  async getPolicy(): Promise<StandbyPolicy> {
    return this.ctx.store.getPolicy();
  }

  async updatePolicy(patch: StandbyPolicyPutInput): Promise<StandbyPolicy> {
    const next = await this.ctx.store.updatePolicy(patch, this.ctx.nowIso());
    await this.ctx.recordEvent({
      kind: 'policy_updated',
      reason: next.enabled ? 'enabled' : 'disabled',
      detail: `revision=${next.revision} pool=${next.priorityPool.length} scope=${next.scope}`,
    });
    this.ctx.publishChange(
      'standby.policy_updated',
      { enabled: next.enabled, revision: next.revision, poolSize: next.priorityPool.length },
      undefined,
      'policy',
    );
    return next;
  }

  async listCandidates(): Promise<{ candidates: StandbyCandidate[]; policyRevision: number }> {
    const policy = await this.ctx.store.getPolicy();
    return {
      candidates: discoverStandbyCandidates(this.ctx.host, policy, this.ctx.now()),
      policyRevision: policy.revision,
    };
  }

  async getStatus(filter?: {
    sessionId?: string;
    matterId?: string;
    limit?: number;
  }): Promise<StandbyStatusResponse> {
    const [policy, duties, events, candidates, topology] = await Promise.all([
      this.ctx.store.getPolicy(),
      this.ctx.store.listDuties({
        ...(filter?.sessionId && { sessionId: filter.sessionId }),
        ...(filter?.matterId && { matterId: filter.matterId }),
        limit: filter?.limit ?? 50,
      }),
      this.ctx.store.listEvents(filter?.limit ?? 40),
      this.ctx.host
        .listSuccessionCandidates?.()
        .catch(() => [] as readonly SessionSuccessionCandidate[]) ??
        Promise.resolve([] as readonly SessionSuccessionCandidate[]),
      this.ctx.host.readSessionTopology?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ]);
    const activeDuties = duties.filter(
      (d) => d.status === 'on_duty' || d.status === 'origin_recovered',
    );
    const matters: StandbyMatterOption[] = candidates.map((c) => ({
      id: c.groupId,
      title: c.groupTitle,
      sessionId: c.sessionId,
      kind: topology?.get(c.sessionId)?.groupId ? 'matter_lead' : 'captain',
    }));
    return { policy, duties, activeDuties, events, matters };
  }

  manualSwitch(input: StandbySwitchInput, request?: unknown): Promise<StandbySwitchResponse> {
    return executeManualSwitch(this.ctx, input, request);
  }

  returnToOrigin(input: StandbyReturnInput, request?: unknown): Promise<StandbyReturnResponse> {
    return executeReturnToOrigin(this.ctx, input, request);
  }

  dismissReturn(input: StandbyDismissReturnInput): Promise<{ duty: StandbyDuty }> {
    return executeDismissReturn(this.ctx, input);
  }

  handleEvent(event: PierEvent): void {
    if (event.type === 'quota.channel_exhausted') {
      const payload = event.payload as
        | { agent?: unknown; provider?: unknown; reason?: unknown }
        | undefined;
      const agent = typeof payload?.agent === 'string' ? payload.agent : event.agent;
      const provider = normalizeProviderId(
        typeof payload?.provider === 'string' ? payload.provider : undefined,
      );
      const reason = typeof payload?.reason === 'string' ? payload.reason : 'quota_exhausted';
      void this.onChannelExhausted(agent, provider, reason).catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.channel_exhausted_failed', {
          agent,
          provider,
          code: err instanceof PierError ? err.code : 'standby_auto_switch_failed',
        });
      });
      return;
    }

    if (event.type === 'turn.failed' && event.lastFailure?.kind === 'quota_exhausted') {
      void this.onSessionTurnQuotaFailed(event).catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.turn_failed_handler_error', {
          sessionId: event.sessionId,
          code: err instanceof PierError ? err.code : 'standby_turn_failed_error',
        });
      });
      return;
    }

    if (event.type === 'quota.channel_recovered') {
      const payload = event.payload as
        | { agent?: unknown; provider?: unknown; remainingPercent?: unknown }
        | undefined;
      const agent = typeof payload?.agent === 'string' ? payload.agent : event.agent;
      const provider = normalizeProviderId(
        typeof payload?.provider === 'string' ? payload.provider : undefined,
      );
      const remainingPercent =
        typeof payload?.remainingPercent === 'number' && Number.isFinite(payload.remainingPercent)
          ? payload.remainingPercent
          : undefined;
      void this.onChannelRecovered(agent, provider, remainingPercent).catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.channel_recovered_failed', {
          agent,
          provider,
          code: err instanceof PierError ? err.code : 'standby_recovery_failed',
        });
      });
      return;
    }

    if (
      event.sessionId &&
      (event.type === 'turn.completed' ||
        (event.type === 'session.activity' && event.activity?.state === 'idle'))
    ) {
      void this.onStandbySessionIdle(event.sessionId).catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.idle_reconcile_failed', {
          sessionId: event.sessionId,
          code: err instanceof PierError ? err.code : 'standby_idle_failed',
        });
      });
    }
  }

  private async onChannelExhausted(agent: string, provider: string, reason: string): Promise<void> {
    const policy = await this.ctx.store.getPolicy();
    if (!policy.enabled || policy.priorityPool.length === 0) return;

    const exhaustedKey = buildChannelKey(agent, provider);
    const [candidates, listed] = await Promise.all([
      this.ctx.host
        .listSuccessionCandidates?.()
        .catch(() => [] as readonly SessionSuccessionCandidate[]) ??
        Promise.resolve([] as readonly SessionSuccessionCandidate[]),
      this.ctx.host.listSessions().catch(() => ({ sessions: [] as Session[], issues: [] })),
    ]);
    const sessionById = new Map(listed.sessions.map((s) => [s.id, s]));

    for (const candidate of candidates) {
      if (candidate.isCutoverBlocked) continue;
      if (!isMatterInScope(policy, candidate.groupId)) continue;
      const session = sessionById.get(candidate.sessionId);
      const sessionAgent = session?.agent;
      if (!sessionAgent) continue;
      let sessionProvider = normalizeProviderId(session?.provider);
      if (!session?.provider) {
        const cfg = await readSessionConfigSafe(this.ctx.host, candidate.sessionId);
        sessionProvider = normalizeProviderId(
          cfg?.provider ?? cfg?.session.provider ?? nativeProviderId,
        );
      }
      if (buildChannelKey(sessionAgent, sessionProvider) !== exhaustedKey) continue;
      await this.tryAutoSwitchSession({
        policy,
        sessionId: candidate.sessionId,
        matterId: candidate.groupId,
        currentAgent: sessionAgent,
        currentProvider: sessionProvider,
        reason,
      });
    }
  }

  private async onSessionTurnQuotaFailed(event: PierEvent): Promise<void> {
    if (!event.sessionId) return;
    const policy = await this.ctx.store.getPolicy();
    if (!policy.enabled || policy.priorityPool.length === 0) return;

    const classification = await classifyTarget(this.ctx.host, event.sessionId);
    const activeDuty = await this.ctx.store.getActiveDutyBySession(event.sessionId);
    const inScope =
      Boolean(activeDuty && activeDuty.standbySessionId === event.sessionId) ||
      isMatterInScope(policy, classification.matterId);
    if (!inScope) return;

    let currentAgent = event.lastFailure?.agent ?? event.agent;
    let currentProvider = normalizeProviderId(event.lastFailure?.providerId);
    if (!event.lastFailure?.providerId) {
      const cfg = await readSessionConfigSafe(this.ctx.host, event.sessionId);
      if (cfg) {
        currentAgent = cfg.session.agent;
        currentProvider = normalizeProviderId(cfg.provider ?? cfg.session.provider);
      }
    }

    await this.tryAutoSwitchSession({
      policy,
      sessionId: event.sessionId,
      matterId: classification.matterId ?? activeDuty?.matterId,
      currentAgent,
      currentProvider,
      reason: event.lastFailure?.code || 'quota_exhausted',
    });
  }

  private async tryAutoSwitchSession(params: {
    policy: StandbyPolicy;
    sessionId: string;
    matterId?: string;
    currentAgent: string;
    currentProvider: string;
    reason: string;
  }): Promise<StandbyDuty | undefined> {
    const lockKey = params.matterId ? `matter:${params.matterId}` : `session:${params.sessionId}`;
    if (this.ctx.inFlightLocks.has(lockKey)) return undefined;

    const currentKey = buildChannelKey(params.currentAgent, params.currentProvider);
    const dedupeKey = `${lockKey}:${currentKey}`;
    const lastHandled = this.recentExhaustionHandled.get(dedupeKey);
    if (lastHandled !== undefined && this.ctx.now() - lastHandled < 5_000) {
      return undefined;
    }

    this.ctx.inFlightLocks.add(lockKey);
    try {
      const existingDuty = params.matterId
        ? await this.ctx.store.getActiveDutyByMatter(params.matterId)
        : await this.ctx.store.getActiveDutyBySession(params.sessionId);

      if (existingDuty && existingDuty.originSessionId === params.sessionId) {
        return existingDuty;
      }

      const pool = effectivePoolForMatter(params.policy, params.matterId);
      const sourceTrustDomain =
        existingDuty?.trustDomain ??
        resolveSourceTrustDomain(
          this.ctx.host,
          params.policy,
          params.currentAgent,
          params.currentProvider,
          params.matterId,
        );

      const extraCooling = new Set<string>([currentKey]);
      if (existingDuty) extraCooling.add(existingDuty.originChannelKey);

      const picked = await pickNextCandidate(this.ctx, {
        policy: params.policy,
        pool,
        currentChannelKey: currentKey,
        sourceTrustDomain,
        sessionId: params.sessionId,
        matterId: params.matterId,
        extraCoolingKeys: extraCooling,
      });
      if (!picked) return undefined;

      this.recentExhaustionHandled.set(dedupeKey, this.ctx.now());

      const cfg = await readSessionConfigSafe(this.ctx.host, params.sessionId);
      const originModel = cfg?.replySelection?.model;
      const originEffort = cfg?.replySelection?.effort;
      const originLabel = resolveChannelLabel(
        params.currentAgent,
        params.currentProvider,
        this.ctx.host.listProviders(),
        this.ctx.host.listRuntimeSources?.() ?? [],
        pool,
        originModel,
      );
      const standbyChannelKey = buildChannelKey(picked.agent, picked.provider);
      const note = `原通道 ${originLabel} 额度已用完，已由 ${picked.label} 自动顶班接力。`;

      const handover = await executeStandbyHandover(this.ctx.host, {
        fromSessionId: params.sessionId,
        matterId: params.matterId,
        target: {
          agent: picked.agent,
          provider: picked.provider,
          ...(picked.model && { model: picked.model }),
          ...(picked.effort && { effort: picked.effort }),
        },
        note,
      });

      const nowIso = this.ctx.nowIso();
      let duty: StandbyDuty;
      if (existingDuty) {
        const updated = await this.ctx.store.updateDuty(existingDuty.id, {
          standbySessionId: handover.toSessionId,
          standbyChannelKey,
          standbyLabel: picked.label,
          standbyAgent: picked.agent,
          standbyProvider: picked.provider,
          standbyModel: picked.model ?? null,
          standbyEffort: picked.effort ?? null,
          status: 'on_duty',
          switchedAt: nowIso,
          recoveredAt: null,
          dismissedReturnAt: null,
          lastReason: params.reason,
          updatedAt: nowIso,
        });
        duty = updated ?? existingDuty;
      } else {
        duty = await this.ctx.store.createDuty({
          id: randomUUID(),
          ...(handover.matterId && { matterId: handover.matterId }),
          targetKind: handover.targetKind,
          originSessionId: params.sessionId,
          standbySessionId: handover.toSessionId,
          originChannelKey: currentKey,
          originLabel,
          standbyChannelKey,
          standbyLabel: picked.label,
          originAgent: params.currentAgent,
          originProvider: params.currentProvider,
          ...(originModel && { originModel }),
          ...(originEffort && { originEffort }),
          standbyAgent: picked.agent,
          standbyProvider: picked.provider,
          ...(picked.model && { standbyModel: picked.model }),
          ...(picked.effort && { standbyEffort: picked.effort }),
          ...(sourceTrustDomain && { trustDomain: sourceTrustDomain }),
          status: 'on_duty',
          switchedAt: nowIso,
          lastReason: params.reason,
          updatedAt: nowIso,
        });
      }

      await this.ctx.recordEvent({
        kind: 'auto_switch',
        dutyId: duty.id,
        sessionId: handover.toSessionId,
        ...(duty.matterId && { matterId: duty.matterId }),
        originChannelKey: duty.originChannelKey,
        targetChannelKey: standbyChannelKey,
        reason: params.reason,
        detail: `${duty.originLabel} -> ${duty.standbyLabel}`,
      });
      this.ctx.publishChange(
        'standby.duty_changed',
        {
          dutyId: duty.id,
          status: duty.status,
          originSessionId: duty.originSessionId,
          standbySessionId: duty.standbySessionId,
          standbyLabel: duty.standbyLabel,
        },
        duty.standbySessionId,
        duty.id,
      );
      return duty;
    } finally {
      this.ctx.inFlightLocks.delete(lockKey);
    }
  }

  private async isSessionRunning(sessionId: string): Promise<boolean> {
    try {
      const detail = await this.ctx.host.readSession(sessionId, 1);
      return detail.session.activity.state === 'running';
    } catch (err) {
      this.ctx.host.log('debug', 'pier.standby.read_session_state_failed', {
        sessionId,
        code: err instanceof PierError ? err.code : 'read_failed',
      });
      return false;
    }
  }

  private async evaluateDutyRecovery(
    duty: StandbyDuty,
    policy: StandbyPolicy,
    remainingPercentOverride?: number,
  ): Promise<void> {
    if (duty.status !== 'on_duty') return;
    const switchedMs = Date.parse(duty.switchedAt);
    const hysteresisMs = policy.hysteresisMinutes * 60_000;
    if (Number.isFinite(switchedMs) && this.ctx.now() - switchedMs < hysteresisMs) {
      this.ctx.pendingRecoveryDutyIds.add(duty.id);
      return;
    }

    let remainingPercent = remainingPercentOverride;
    if (remainingPercent === undefined && this.ctx.host.readQuotaOverview) {
      try {
        const overview = await this.ctx.host.readQuotaOverview();
        remainingPercent = extractRemainingPercent(overview, duty.originAgent, duty.originProvider);
      } catch (err) {
        this.ctx.host.log('debug', 'pier.standby.quota_overview_unavailable', {
          dutyId: duty.id,
          code: err instanceof PierError ? err.code : 'quota_overview_failed',
        });
        remainingPercent = undefined;
      }
    }
    if (remainingPercent !== undefined && remainingPercent < policy.recoveryMinRemainPct) {
      this.ctx.pendingRecoveryDutyIds.add(duty.id);
      return;
    }

    if (await this.isSessionRunning(duty.standbySessionId)) {
      this.ctx.pendingRecoveryDutyIds.add(duty.id);
      return;
    }

    this.ctx.pendingRecoveryDutyIds.delete(duty.id);
    const nowIso = this.ctx.nowIso();
    const updated = await this.ctx.store.updateDuty(duty.id, {
      status: 'origin_recovered',
      recoveredAt: nowIso,
      dismissedReturnAt: null,
      updatedAt: nowIso,
    });
    if (!updated) return;

    await this.ctx.recordEvent({
      kind: 'origin_recovered',
      dutyId: updated.id,
      sessionId: updated.standbySessionId,
      ...(updated.matterId && { matterId: updated.matterId }),
      originChannelKey: updated.originChannelKey,
      targetChannelKey: updated.standbyChannelKey,
      reason: 'quota_recovered',
      ...(remainingPercent !== undefined && { detail: `remainingPct=${remainingPercent}` }),
    });
    this.ctx.publishChange(
      'standby.origin_recovered',
      {
        dutyId: updated.id,
        status: updated.status,
        standbySessionId: updated.standbySessionId,
        originLabel: updated.originLabel,
      },
      updated.standbySessionId,
      updated.id,
    );

    if (policy.returnMode === 'auto_idle') {
      await executeReturnToOrigin(this.ctx, { dutyId: updated.id });
    }
  }

  private async onChannelRecovered(
    agent: string,
    provider: string,
    remainingPercent?: number,
  ): Promise<void> {
    const channelKey = buildChannelKey(agent, provider);
    const [policy, duties] = await Promise.all([
      this.ctx.store.getPolicy(),
      this.ctx.store.listDuties({ statuses: ['on_duty'] }),
    ]);
    for (const duty of duties) {
      if (duty.originChannelKey !== channelKey) continue;
      await this.evaluateDutyRecovery(duty, policy, remainingPercent);
    }
  }

  private async onStandbySessionIdle(sessionId: string): Promise<void> {
    const duty = await this.ctx.store.getActiveDutyBySession(sessionId);
    if (!duty || duty.status !== 'on_duty' || duty.standbySessionId !== sessionId) return;
    const isCooling = buildActiveExhaustionMap(
      this.ctx.host.listQuotaExhaustions?.() ?? [],
      this.ctx.now(),
    ).has(duty.originChannelKey);
    if (isCooling) return;
    const policy = await this.ctx.store.getPolicy();
    await this.evaluateDutyRecovery(duty, policy);
  }
}
