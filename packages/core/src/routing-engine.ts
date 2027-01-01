import type { ChannelQuotaExhaustion } from './quota.ts';
import { nativeProviderId, type TrustDomain } from './providers.ts';
import {
  findReplyModel,
  type ReplyModel,
  type ReplyModels,
  type ReplySettings,
} from './replies.ts';
import type {
  RoutingBudget,
  RoutingDecision,
  RoutingExplicitSelection,
  RoutingNeed,
  RoutingOperation,
  RoutingPolicyPack,
  RoutingPreferenceRule,
  RoutingQuotaDeviceSnapshot,
  RoutingRiskLevel,
} from './routing-schema.ts';
import {
  applyObservedExhaustionFilter,
  assessCandidateQuota,
  classifyBudgetEligibility,
  computeDecisionValiditySeconds,
  formatQuotaSummary,
  isBelowSoftWeeklyReserve,
  normalizeRoutingProvider,
  routingModelMatchesId,
  type RoutingBudgetEligibility,
  type RoutingQuotaAssessment,
} from './routing-quota.ts';
import {
  filterRoutingChannelsByScope,
  findForbidViolation,
  policyEntryMatches,
  preferenceRuleMatchesCandidate,
} from './routing-rules.ts';
import {
  collectPreferredEfforts,
  evaluateCandidateConstraintTier,
  extractConstraintLayers,
  findFailedRequireRule,
  reconcileConstraintLayers,
  recordBlockedReason,
  resolveLayerRequiredEffort,
  type EvaluatedTierOutcome,
  type TierEvaluation,
} from './routing-constraints.ts';

export interface RoutingCatalogChannel {
  deviceId: string;
  sourceBindingId?: string;
  agent: string;
  provider: string;
  readonly trustDomain?: TrustDomain;
  catalog: ReplyModels;
  isDefaultGateway?: boolean;
  observedExhaustion?: ChannelQuotaExhaustion;
}

export interface RoutingEngineInput {
  operation: RoutingOperation;
  role?: string;
  risk?: RoutingRiskLevel;
  needs?: readonly RoutingNeed[];
  budget?: RoutingBudget;
  explicit?: RoutingExplicitSelection;
  rolePreset?: Pick<RoutingExplicitSelection, 'agent' | 'provider' | 'model' | 'effort'>;
  inherited?: {
    agent?: string;
    provider?: string;
    model?: string;
  };
  channels: readonly RoutingCatalogChannel[];
  /** Optional read-only trust domain allowlist (fail-closed when supplied). */
  allowedTrustDomains?: readonly TrustDomain[];
  /** True when the catalog loader already rejected an explicit agent/provider before reading catalogs. */
  explicitChannelRejected?: boolean;
  quotaDevice?: RoutingQuotaDeviceSnapshot;
  policy?: RoutingPolicyPack;
  /** Personal workspace preference rules (strictly higher precedence than scoped rules). */
  workspacePreferences?: readonly RoutingPreferenceRule[];
  /** Shared/scoped preference rules ordered nearest-first (current scope before ancestors). */
  scopedPreferences?: readonly RoutingPreferenceRule[];
  revisions: {
    catalog: string;
    policy: string;
    preference: string;
  };
  nowMs?: number;
  quotaTtlSeconds?: number;
  softWeeklyTtlSeconds?: number;
}

interface RawCandidate {
  channel: RoutingCatalogChannel;
  provider: string;
  model: ReplyModel;
  preferredEfforts: string[];
  quota: RoutingQuotaAssessment;
  weeklyReserveThreshold?: number;
  budgetEligibility: RoutingBudgetEligibility;
  belowWeeklyReserve: boolean;
  matchingPolicyIndex: number;
  rolePresetMatch: boolean;
  inheritedMatch: boolean;
  workspaceOutcome: EvaluatedTierOutcome;
  combinedOutcome?: TierEvaluation;
}

interface ScoredCandidate {
  channel: RoutingCatalogChannel;
  provider: string;
  model: ReplyModel;
  effort?: string;
  quota: RoutingQuotaAssessment;
  weeklyReserveThreshold?: number;
  budgetEligibility: RoutingBudgetEligibility;
  belowWeeklyReserve: boolean;
  preferenceRank: number;
  policyRank: number;
  rolePresetMatch: boolean;
  inheritedMatch: boolean;
  reasons: string[];
}

const defaultQuotaTtlSeconds = 60;
const defaultDecisionTtlSeconds = 30;

function pushUnique(target: string[], code: string): void {
  if (target.length < 3 && !target.includes(code)) target.push(code);
}

function matchesSelectionHint(
  hint: { agent?: string; provider?: string; model?: string } | undefined,
  agent: string,
  provider: string,
  model: ReplyModel,
): boolean {
  if (!hint) return false;
  if (hint.agent && hint.agent !== agent) return false;
  if (hint.provider && normalizeRoutingProvider(hint.provider) !== provider) return false;
  if (hint.model && !routingModelMatchesId(model, hint.model)) return false;
  return true;
}

/**
 * Pure deterministic model + effort routing resolver.
 * Precedence: explicit (this turn) > workspace (personal) > scoped (shared) > policy pack > neutral default.
 * Global hard `forbid` rules across all scopes can never be relaxed by any lower or shared rule.
 */
export function evaluateRoutingDecision(input: RoutingEngineInput): RoutingDecision {
  const nowMs = input.nowMs ?? Date.now();
  const ttlSeconds = input.quotaTtlSeconds ?? defaultQuotaTtlSeconds;
  const hasHardQuotaConstraint = Boolean(
    input.budget?.requireFreshQuota === true || input.budget?.weeklyReservePercent !== undefined,
  );
  const role = input.role?.trim() || 'work';
  const risk: RoutingRiskLevel = input.risk ?? 'medium';
  const needsImages = Boolean(input.needs?.includes('images'));
  const allowLongRun = input.budget?.allowLongRun ?? input.policy?.defaults?.allowLongRun ?? false;
  const explicit = input.explicit ?? {};
  const layers = extractConstraintLayers(
    role,
    input.workspacePreferences ?? [],
    input.scopedPreferences ?? [],
  );
  const rolePolicyEntries = [
    ...(input.policy?.roles[role] ?? []),
    ...(role !== 'general' ? (input.policy?.roles.general ?? []) : []),
  ];

  const defaultQuota: RoutingQuotaAssessment = {
    state:
      input.quotaDevice?.status && input.quotaDevice.status !== 'ready'
        ? input.quotaDevice.status
        : 'unknown',
    binding: 'none',
    exhausted: false,
  };
  const blocked = (
    reasonCode: string,
    blockedReason: string,
    quota = defaultQuota,
  ): RoutingDecision => ({
    status: 'blocked',
    reasons: [reasonCode],
    quota: formatQuotaSummary(quota),
    revision: input.revisions,
    validForSeconds: 0,
    blockedReason,
  });
  if (input.channels.length === 0) {
    return input.explicitChannelRejected
      ? blocked(
          'explicit_channel_unavailable',
          'Requested agent or provider is not available in the authorized catalog',
        )
      : blocked('no_available_channel', 'No authorized executable model catalog is available');
  }

  const workspaceReqEffortRes = resolveLayerRequiredEffort(
    'workspace',
    layers.workspaceRequireRules,
  );
  if (!workspaceReqEffortRes.ok) {
    return blocked(workspaceReqEffortRes.code, workspaceReqEffortRes.message);
  }
  const scopedReqEffortRes = resolveLayerRequiredEffort('scoped', layers.scopedRequireRules);

  const channelFilter = filterRoutingChannelsByScope(
    input.channels,
    explicit,
    input.allowedTrustDomains,
  );
  if (!channelFilter.ok) {
    return blocked(channelFilter.code, channelFilter.message);
  }
  const filteredChannels = channelFilter.channels;

  const hasScopedConstraints =
    layers.scopedRequireRules.length > 0 || layers.scopedCapRules.length > 0;
  const combinedRequireRules = [...layers.workspaceRequireRules, ...layers.scopedRequireRules];
  const combinedCapRules = [...layers.workspaceCapRules, ...layers.scopedCapRules];

  const rawCandidates: RawCandidate[] = [];
  let firstBlocked: { code: string; message: string; quota?: RoutingQuotaAssessment } | undefined;
  let forbiddenScopedTarget: { code: string; message: string } | undefined;

  for (const channel of filteredChannels) {
    const provider = normalizeRoutingProvider(channel.provider);
    if (explicit.model && channel.catalog.controls?.model === false) {
      firstBlocked = recordBlockedReason(firstBlocked, {
        code: 'model_control_unavailable',
        message: `Model selection is managed natively for ${channel.agent}`,
      });
      continue;
    }

    const modelsToConsider: ReplyModel[] = explicit.model
      ? (() => {
          const found = findReplyModel(channel.catalog.models, explicit.model);
          if (!found) {
            firstBlocked = recordBlockedReason(firstBlocked, {
              code: 'unknown_model',
              message: `Model "${explicit.model}" is not present in ${channel.agent}/${provider} catalog`,
            });
            return [];
          }
          return [found];
        })()
      : [...channel.catalog.models];

    for (const model of modelsToConsider) {
      const forbidViolation = findForbidViolation(layers.allForbidRules, {
        role,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        effort: explicit.effort,
      });
      if (forbidViolation) {
        firstBlocked = recordBlockedReason(firstBlocked, {
          code: 'route_forbidden',
          message: forbidViolation.reason,
        });
        if (
          !forbiddenScopedTarget &&
          layers.scopedRequireRules.length > 0 &&
          !findFailedRequireRule(layers.scopedRequireRules, {
            role,
            agent: channel.agent,
            provider,
            model,
            rawModel: explicit.model ?? model.id,
            availableEfforts: model.efforts.map((e) => e.id),
          })
        ) {
          forbiddenScopedTarget = {
            code: 'route_forbidden',
            message: forbidViolation.reason,
          };
        }
        continue;
      }

      if (needsImages && model.acceptsImages === false) {
        firstBlocked = recordBlockedReason(firstBlocked, {
          code: 'image_unsupported',
          message: `Model ${model.id} does not support image inputs`,
        });
        continue;
      }

      const matchingPolicyIndex = rolePolicyEntries.findIndex((entry) =>
        policyEntryMatches(entry, channel, model, risk, needsImages),
      );
      const matchingPolicyEntry =
        matchingPolicyIndex >= 0 ? rolePolicyEntries[matchingPolicyIndex] : undefined;

      const preferredEfforts = collectPreferredEfforts({
        role,
        agent: channel.agent,
        provider,
        model,
        orderedPreferRules: layers.orderedPreferRules,
        rolePreset: input.rolePreset,
        matchingPolicyEntry,
      });

      const workspaceOutcome = evaluateCandidateConstraintTier({
        role,
        risk,
        agent: channel.agent,
        provider,
        model,
        rawModel: explicit.model ?? model.id,
        catalog: channel.catalog,
        explicitEffort: explicit.effort,
        allowLongRun,
        forbidRules: layers.allForbidRules,
        requireRules: layers.workspaceRequireRules,
        requiredEffort: workspaceReqEffortRes.effort,
        capRules: layers.workspaceCapRules,
        preferredEfforts,
      });
      if (!workspaceOutcome.ok) {
        firstBlocked = recordBlockedReason(firstBlocked, {
          code: workspaceOutcome.code,
          message: workspaceOutcome.message,
        });
        continue;
      }

      let combinedOutcome: TierEvaluation | undefined;
      if (hasScopedConstraints) {
        if (!scopedReqEffortRes.ok) {
          combinedOutcome = {
            ok: false,
            code: scopedReqEffortRes.code,
            message: scopedReqEffortRes.message,
          };
        } else if (
          workspaceReqEffortRes.effort &&
          scopedReqEffortRes.effort &&
          workspaceReqEffortRes.effort !== scopedReqEffortRes.effort
        ) {
          combinedOutcome = {
            ok: false,
            code: 'requirement_conflict',
            message: `Workspace required effort "${workspaceReqEffortRes.effort}" conflicts with scoped required effort "${scopedReqEffortRes.effort}"`,
          };
        } else {
          combinedOutcome = evaluateCandidateConstraintTier({
            role,
            risk,
            agent: channel.agent,
            provider,
            model,
            rawModel: explicit.model ?? model.id,
            catalog: channel.catalog,
            explicitEffort: explicit.effort,
            allowLongRun,
            forbidRules: layers.allForbidRules,
            requireRules: combinedRequireRules,
            requiredEffort: workspaceReqEffortRes.effort ?? scopedReqEffortRes.effort,
            capRules: combinedCapRules,
            preferredEfforts,
          });
        }
      }

      const quota = assessCandidateQuota(
        channel,
        model,
        input.quotaDevice,
        nowMs,
        ttlSeconds,
        input.softWeeklyTtlSeconds,
      );
      if (quota.state === 'fresh' && quota.exhausted) {
        firstBlocked = recordBlockedReason(firstBlocked, {
          code: 'quota_exhausted',
          message: `Quota window is exhausted for ${channel.agent}/${provider}/${model.id}`,
          quota,
        });
        continue;
      }

      const hardWeeklyReserveThreshold = input.budget?.weeklyReservePercent;
      const weeklyReserveThreshold =
        hardWeeklyReserveThreshold ??
        matchingPolicyEntry?.weeklyReservePercent ??
        input.policy?.defaults?.weeklyReservePercent;
      const budgetEligibility = classifyBudgetEligibility(quota, {
        requireFreshQuota: input.budget?.requireFreshQuota,
        weeklyReservePercent: hardWeeklyReserveThreshold,
      });

      rawCandidates.push({
        channel,
        provider,
        model,
        preferredEfforts,
        quota,
        weeklyReserveThreshold,
        budgetEligibility,
        belowWeeklyReserve:
          hardWeeklyReserveThreshold !== undefined
            ? budgetEligibility === 'verified_below_reserve'
            : isBelowSoftWeeklyReserve(quota, weeklyReserveThreshold),
        matchingPolicyIndex,
        rolePresetMatch: matchesSelectionHint(input.rolePreset, channel.agent, provider, model),
        inheritedMatch: matchesSelectionHint(input.inherited, channel.agent, provider, model),
        workspaceOutcome,
        combinedOutcome,
      });
    }
  }

  if (rawCandidates.length === 0) {
    return blocked(
      firstBlocked?.code ?? 'no_compatible_candidate',
      firstBlocked?.message ?? 'No candidate satisfies all routing constraints',
      firstBlocked?.quota ?? defaultQuota,
    );
  }

  const reconciled = reconcileConstraintLayers(
    rawCandidates,
    layers,
    workspaceReqEffortRes.effort,
    scopedReqEffortRes,
    (raw, subset) =>
      evaluateCandidateConstraintTier({
        role,
        risk,
        agent: raw.channel.agent,
        provider: raw.provider,
        model: raw.model,
        rawModel: explicit.model ?? raw.model.id,
        catalog: raw.channel.catalog,
        explicitEffort: explicit.effort,
        allowLongRun,
        forbidRules: layers.allForbidRules,
        requireRules: subset.requireRules,
        requiredEffort: subset.requiredEffort,
        capRules: subset.capRules,
        preferredEfforts: raw.preferredEfforts,
      }),
  );
  if (!reconciled.ok) {
    if (forbiddenScopedTarget) {
      return blocked(forbiddenScopedTarget.code, forbiddenScopedTarget.message);
    }
    return blocked(reconciled.code, reconciled.message);
  }

  // P1-3: Score `prefer` rules using the candidate's FINAL resolved `effort` so
  // `(model, effort)` preferences only award ranking/reason when that effort actually wins.
  let pool: ScoredCandidate[] = reconciled.entries.map(({ raw, outcome }) => {
    const matchingPreferIndex = layers.orderedPreferRules.findIndex((rule) =>
      preferenceRuleMatchesCandidate(rule, {
        role,
        agent: raw.channel.agent,
        provider: raw.provider,
        model: raw.model,
        rawModel: raw.model.id,
        effort: outcome.effort,
      }),
    );

    const reasons: string[] = [];
    if (explicit.model || explicit.agent || explicit.provider) {
      pushUnique(reasons, 'explicit_constraint');
    }
    if (reconciled.scopedOverridden) pushUnique(reasons, 'scoped_constraint_overridden');
    if (matchingPreferIndex >= 0) pushUnique(reasons, 'preference_matched');
    else if (raw.matchingPolicyIndex >= 0) pushUnique(reasons, 'policy_matched');
    if (outcome.effortCap && !explicit.effort) pushUnique(reasons, 'effort_capped');
    if (needsImages) pushUnique(reasons, 'image_supported');
    if (raw.quota.state === 'fresh') {
      if (raw.belowWeeklyReserve) pushUnique(reasons, 'weekly_below_reserve');
      else if (
        raw.weeklyReserveThreshold !== undefined &&
        raw.quota.weeklyRemainingPercent !== undefined
      ) {
        pushUnique(reasons, 'weekly_above_reserve');
      } else {
        pushUnique(reasons, 'quota_fresh');
      }
    } else {
      pushUnique(reasons, `quota_${raw.quota.state}`);
      if (raw.belowWeeklyReserve) pushUnique(reasons, 'weekly_below_reserve');
    }
    if (reasons.length === 0) pushUnique(reasons, `role_${role}_default`);

    return {
      channel: raw.channel,
      provider: raw.provider,
      model: raw.model,
      effort: outcome.effort,
      quota: raw.quota,
      weeklyReserveThreshold: raw.weeklyReserveThreshold,
      budgetEligibility: raw.budgetEligibility,
      belowWeeklyReserve: raw.belowWeeklyReserve,
      preferenceRank: matchingPreferIndex >= 0 ? matchingPreferIndex : Number.MAX_SAFE_INTEGER,
      policyRank: raw.matchingPolicyIndex >= 0 ? raw.matchingPolicyIndex : Number.MAX_SAFE_INTEGER,
      rolePresetMatch: raw.rolePresetMatch,
      inheritedMatch: raw.inheritedMatch,
      reasons,
    };
  });

  const exhaustionRes = applyObservedExhaustionFilter(pool, explicit, nowMs);
  if (!exhaustionRes.ok) return blocked(exhaustionRes.code, exhaustionRes.message);
  pool = exhaustionRes.pool;

  // P0-1: Hard budget constraints strictly filter the eligible winner pool to `verified_ok`.
  if (hasHardQuotaConstraint) {
    const verifiedOk = pool.filter((c) => c.budgetEligibility === 'verified_ok');
    if (verifiedOk.length === 0) {
      const missing = pool.find((c) => c.budgetEligibility === 'missing_observation');
      if (missing) {
        const missingReason =
          missing.quota.state === 'fresh'
            ? 'quota_weekly_window_missing'
            : `quota_${missing.quota.state}`;
        return {
          status: 'needs_observation',
          observationNeeded: true,
          reasons: ['quota_observation_required', missingReason],
          quota: formatQuotaSummary(missing.quota),
          revision: input.revisions,
          validForSeconds: 0,
          observationHint:
            'Fresh verified quota observation covering required windows is needed before applying hard budget constraints.',
        };
      }
      const sample = pool[0]!;
      return blocked(
        'weekly_reserve_reached',
        `All eligible pools are at or below the ${input.budget?.weeklyReservePercent ?? sample.weeklyReserveThreshold}% weekly reserve`,
        sample.quota,
      );
    }
    pool = verifiedOk;
  }

  pool.sort((a, b) => {
    if (a.belowWeeklyReserve !== b.belowWeeklyReserve) return a.belowWeeklyReserve ? 1 : -1;
    if (a.preferenceRank !== b.preferenceRank) return a.preferenceRank - b.preferenceRank;
    if (a.rolePresetMatch !== b.rolePresetMatch) return a.rolePresetMatch ? -1 : 1;
    if (a.policyRank !== b.policyRank) return a.policyRank - b.policyRank;
    if (a.inheritedMatch !== b.inheritedMatch) return a.inheritedMatch ? -1 : 1;
    const aDefault = a.model.isDefault ? 0 : 1;
    const bDefault = b.model.isDefault ? 0 : 1;
    if (aDefault !== bDefault) return aDefault - bDefault;
    const aDefaultGw = a.channel.isDefaultGateway ? 0 : 1;
    const bDefaultGw = b.channel.isDefaultGateway ? 0 : 1;
    if (aDefaultGw !== bDefaultGw) return aDefaultGw - bDefaultGw;
    const aNative = a.provider === nativeProviderId ? 0 : 1;
    const bNative = b.provider === nativeProviderId ? 0 : 1;
    if (aNative !== bNative) return aNative - bNative;
    return (
      a.channel.agent.localeCompare(b.channel.agent) ||
      a.channel.provider.localeCompare(b.channel.provider) ||
      a.model.id.localeCompare(b.model.id)
    );
  });

  const winner = pool[0]!;
  const settings: ReplySettings = {
    provider: winner.provider,
    model: winner.model.id,
    ...(winner.effort !== undefined && { effort: winner.effort }),
    ...(explicit.permissionMode && { permissionMode: explicit.permissionMode }),
  };

  return {
    status: 'recommended',
    agent: winner.channel.agent,
    ...(winner.channel.trustDomain && { trustDomain: winner.channel.trustDomain }),
    settings,
    reasons: winner.reasons.slice(0, 3),
    quota: formatQuotaSummary(winner.quota),
    revision: input.revisions,
    validForSeconds: computeDecisionValiditySeconds(
      winner.quota,
      input.policy?.expiresAt,
      nowMs,
      defaultDecisionTtlSeconds,
    ),
  };
}
