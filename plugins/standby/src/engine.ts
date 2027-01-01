import { nativeProviderId, PierError, type PierEvent, type Session } from '@ai-pier/core';
import type { PierPluginServerHost, SessionSuccessionCandidate } from '@ai-pier/core/plugin';
import {
  buildActiveExhaustionMap,
  discoverStandbyCandidates,
  resolveChannelLabel,
} from './candidates.ts';
import {
  createStandbyEngineContext,
  effectivePoolForMatter,
  isMatterInScope,
  pickNextCandidate,
  readSessionConfigSafe,
  readTopologySnapshot,
  type StandbyEngineContext,
} from './engine-context.ts';
import { classifyTarget, type ClassifiedStandbyTarget } from './engine-handover.ts';
import {
  evaluateDutyRecovery,
  recoverPendingSwitches,
  StandbyRecoveryDriver,
  type RecoverPendingSwitchesResult,
} from './engine-recovery.ts';
import { executeDurableSwitch } from './engine-durability.ts';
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
  private readonly recovery: StandbyRecoveryDriver;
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
      scheduler: options.scheduler,
      maxEvents: options.maxEvents ?? DEFAULT_MAX_STANDBY_EVENTS,
    });
    this.recovery = new StandbyRecoveryDriver(this.ctx);
    this.ctx.scheduleRecoveryCheck = () => {
      void this.recovery.scheduleNext().catch((err) => {
        this.ctx.host.log('warn', 'pier.standby.schedule_recovery_failed', {
          code: err instanceof PierError ? err.code : 'schedule_recovery_failed',
        });
      });
    };
  }

  async start(): Promise<RecoverPendingSwitchesResult> {
    const recovered = await this.recoverPendingSwitches();
    await this.recovery.scheduleNext();
    return recovered;
  }

  recoverPendingSwitches(): Promise<RecoverPendingSwitchesResult> {
    return recoverPendingSwitches(this.ctx);
  }

  processDueRecoveries(): Promise<void> {
    return this.recovery.processDue();
  }

  close(): void {
    this.recovery.close();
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
    await this.recovery.scheduleNext();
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
    const [policy, duties, events, candidates, topoSnapshot] = await Promise.all([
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
      readTopologySnapshot(this.ctx.host),
    ]);
    const topology = topoSnapshot.items;
    const activeDuties = duties.filter(
      (d) => d.status === 'on_duty' || d.status === 'origin_recovered',
    );
    const matters: StandbyMatterOption[] = candidates.map((c) => {
      const topo = topology?.get(c.sessionId);
      const isLead = Boolean(topo?.groupId && topo.role === 'lead' && !topo.isManagedChild);
      return {
        id: c.groupId,
        title: c.groupTitle,
        sessionId: c.sessionId,
        kind: isLead ? 'matter_lead' : 'captain',
      };
    });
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
        | { agent?: unknown; provider?: unknown; remainingPercent?: unknown; reason?: unknown }
        | undefined;
      const agent = typeof payload?.agent === 'string' ? payload.agent : event.agent;
      const provider = normalizeProviderId(
        typeof payload?.provider === 'string' ? payload.provider : undefined,
      );
      const remainingPercent =
        typeof payload?.remainingPercent === 'number' && Number.isFinite(payload.remainingPercent)
          ? payload.remainingPercent
          : undefined;
      const reason = typeof payload?.reason === 'string' ? payload.reason : undefined;
      void this.onChannelRecovered(agent, provider, { remainingPercent, reason }).catch((err) => {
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
      const classification = await classifyTarget(
        this.ctx.host,
        candidate.sessionId,
        candidate.groupId,
      );
      await this.tryAutoSwitchSession({
        policy,
        sessionId: candidate.sessionId,
        classification,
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
    if (activeDuty?.status === 'switching') return;

    const isActiveStandby = Boolean(activeDuty && activeDuty.standbySessionId === event.sessionId);
    const isScopedLead =
      classification.targetKind !== 'session' && isMatterInScope(policy, classification.matterId);
    if (!isActiveStandby && !isScopedLead) return;

    let currentAgent = event.lastFailure?.agent ?? event.agent;
    let currentProvider = normalizeProviderId(event.lastFailure?.providerId);
    if (!event.lastFailure?.providerId) {
      const cfg = await readSessionConfigSafe(this.ctx.host, event.sessionId);
      if (cfg) {
        currentAgent = cfg.session.agent;
        currentProvider = normalizeProviderId(cfg.provider ?? cfg.session.provider);
      }
    }

    const effectiveClassification: ClassifiedStandbyTarget =
      activeDuty && activeDuty.standbySessionId === event.sessionId
        ? {
            targetKind: activeDuty.targetKind,
            ...(activeDuty.matterId && { matterId: activeDuty.matterId }),
            ...(activeDuty.matterId || classification.groupId
              ? { groupId: activeDuty.matterId ?? classification.groupId }
              : {}),
            ...(activeDuty.targetKind !== 'session' &&
              classification.successionCandidate && {
                successionCandidate: classification.successionCandidate,
              }),
          }
        : classification;

    await this.tryAutoSwitchSession({
      policy,
      sessionId: event.sessionId,
      classification: effectiveClassification,
      currentAgent,
      currentProvider,
      reason: event.lastFailure?.code || 'quota_exhausted',
    });
  }

  private async tryAutoSwitchSession(params: {
    policy: StandbyPolicy;
    sessionId: string;
    classification: ClassifiedStandbyTarget;
    currentAgent: string;
    currentProvider: string;
    reason: string;
  }): Promise<StandbyDuty | undefined> {
    const dutyMatterId = params.classification.matterId;
    const trustMatterId = params.classification.groupId;
    const lockKey = dutyMatterId ? `matter:${dutyMatterId}` : `session:${params.sessionId}`;
    if (this.ctx.inFlightLocks.has(lockKey)) return undefined;

    const currentKey = buildChannelKey(params.currentAgent, params.currentProvider);
    const dedupeKey = `${lockKey}:${currentKey}`;
    const lastHandled = this.recentExhaustionHandled.get(dedupeKey);
    if (lastHandled !== undefined && this.ctx.now() - lastHandled < 5_000) {
      return undefined;
    }

    this.ctx.inFlightLocks.add(lockKey);
    try {
      const existingDuty = dutyMatterId
        ? await this.ctx.store.getActiveDutyByMatter(dutyMatterId)
        : await this.ctx.store.getActiveDutyBySession(params.sessionId);

      if (existingDuty) {
        if (existingDuty.status === 'switching') return undefined;
        if (existingDuty.originSessionId === params.sessionId) {
          return existingDuty;
        }
        if (existingDuty.standbySessionId !== params.sessionId) {
          await this.ctx.recordEvent({
            kind: 'conflict',
            dutyId: existingDuty.id,
            sessionId: params.sessionId,
            ...(dutyMatterId && { matterId: dutyMatterId }),
            originChannelKey: currentKey,
            reason: 'standby_matter_duty_conflict',
            detail: `auto_switch blocked: active duty ${existingDuty.id} belongs to ${existingDuty.originSessionId}->${existingDuty.standbySessionId}`,
          });
          return undefined;
        }
      }

      const pool = effectivePoolForMatter(params.policy, trustMatterId);
      const extraCooling = new Set<string>([currentKey]);
      if (existingDuty) extraCooling.add(existingDuty.originChannelKey);

      const picked = await pickNextCandidate(this.ctx, {
        policy: params.policy,
        pool,
        currentAgent: params.currentAgent,
        currentProvider: params.currentProvider,
        persistedTrustDomain: existingDuty?.trustDomain,
        sessionId: params.sessionId,
        originSessionId: existingDuty?.originSessionId,
        matterId: trustMatterId,
        dutyId: existingDuty?.id,
        action: 'auto_switch',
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
      const standbyChannelKey = buildChannelKey(picked.entry.agent, picked.entry.provider);
      const note = `原通道 ${originLabel} 额度已用完，已由 ${picked.entry.label} 自动顶班接力。`;

      const { duty } = await executeDurableSwitch(this.ctx, {
        action: 'auto_switch',
        fromSessionId: params.sessionId,
        classification: params.classification,
        activeDuty: existingDuty,
        origin: {
          channelKey: currentKey,
          label: originLabel,
          agent: params.currentAgent,
          provider: params.currentProvider,
          ...(originModel && { model: originModel }),
          ...(originEffort && { effort: originEffort }),
        },
        target: {
          channelKey: standbyChannelKey,
          label: picked.entry.label,
          agent: picked.entry.agent,
          provider: normalizeProviderId(picked.entry.provider),
          ...(picked.entry.model && { model: picked.entry.model }),
          ...(picked.entry.effort && { effort: picked.entry.effort }),
        },
        sourceTrustDomain: picked.sourceTrustDomain,
        reason: params.reason,
        note,
      });
      return duty;
    } finally {
      this.ctx.inFlightLocks.delete(lockKey);
    }
  }

  private async onChannelRecovered(
    agent: string,
    provider: string,
    info?: { remainingPercent?: number; reason?: string },
  ): Promise<void> {
    const channelKey = buildChannelKey(agent, provider);
    const [policy, duties] = await Promise.all([
      this.ctx.store.getPolicy(),
      this.ctx.store.listDuties({ statuses: ['on_duty'] }),
    ]);
    for (const duty of duties) {
      if (duty.originChannelKey !== channelKey) continue;
      await evaluateDutyRecovery(this.ctx, duty, policy, {
        ...(info?.remainingPercent !== undefined && {
          remainingPercentOverride: info.remainingPercent,
        }),
        ...(info?.reason !== undefined && { recoveryEventReason: info.reason }),
        fromRecoveryEvent: true,
      });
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
    await evaluateDutyRecovery(this.ctx, duty, policy);
  }
}
