import type { ReplyModel, ReplyModels } from './replies.ts';
import type { RoutingPreferenceRule, RoutingRiskLevel } from './routing-schema.ts';
import {
  computeAllowedEfforts,
  findForbidViolation,
  preferenceRuleMatchesCandidate,
  resolveEffortCap,
  ruleHasAnyMatcher,
  ruleMatchesRole,
  selectEffortForModel,
} from './routing-rules.ts';
import { normalizeRoutingProvider, routingModelMatchesId } from './routing-quota.ts';
import type { RoutingExplicitSelection, RoutingPolicyRoleEntry } from './routing-schema.ts';

export interface RoutingConstraintLayers {
  allForbidRules: RoutingPreferenceRule[];
  workspaceRequireRules: RoutingPreferenceRule[];
  scopedRequireRules: RoutingPreferenceRule[];
  workspaceCapRules: RoutingPreferenceRule[];
  scopedCapRules: RoutingPreferenceRule[];
  orderedPreferRules: RoutingPreferenceRule[];
}

export type LayerEffortResolution =
  | { ok: true; effort?: string }
  | { ok: false; code: 'requirement_conflict'; message: string };

/**
 * Partition preference rules into strict precedence layers:
 * global hard `forbid` > personal `workspace` > shared `scoped`.
 */
export function extractConstraintLayers(
  role: string,
  workspaceRules: readonly RoutingPreferenceRule[],
  scopedRules: readonly RoutingPreferenceRule[],
): RoutingConstraintLayers {
  return {
    allForbidRules: [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid'),
    workspaceRequireRules: workspaceRules.filter(
      (r) => r.action === 'require' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
    ),
    scopedRequireRules: scopedRules.filter(
      (r) => r.action === 'require' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
    ),
    workspaceCapRules: workspaceRules.filter(
      (r) => r.action === 'capEffort' && ruleMatchesRole(r, role) && Boolean(r.effort),
    ),
    scopedCapRules: scopedRules.filter(
      (r) => r.action === 'capEffort' && ruleMatchesRole(r, role) && Boolean(r.effort),
    ),
    orderedPreferRules: [...workspaceRules, ...scopedRules].filter(
      (r) => r.action === 'prefer' && ruleMatchesRole(r, role) && ruleHasAnyMatcher(r),
    ),
  };
}

/**
 * Resolve required effort within a single precedence layer.
 * Multiple distinct `require.effort` values in the same layer are mutually
 * exclusive and MUST surface an explicit `requirement_conflict` rather than
 * silently keeping the first rule.
 */
export function resolveLayerRequiredEffort(
  layerLabel: string,
  rules: readonly RoutingPreferenceRule[],
): LayerEffortResolution {
  const distinct = [...new Set(rules.map((r) => r.effort).filter((e): e is string => Boolean(e)))];
  if (distinct.length > 1) {
    return {
      ok: false,
      code: 'requirement_conflict',
      message: `Conflicting require effort rules in ${layerLabel} scope: ${distinct.join(' vs ')}`,
    };
  }
  return { ok: true, effort: distinct[0] };
}

export function findFailedRequireRule(
  rules: readonly RoutingPreferenceRule[],
  candidate: {
    role: string;
    agent: string;
    provider: string;
    model: ReplyModel;
    rawModel: string;
    availableEfforts: readonly string[];
  },
): RoutingPreferenceRule | undefined {
  return rules.find(
    (rule) =>
      !preferenceRuleMatchesCandidate(rule, {
        role: candidate.role,
        agent: candidate.agent,
        provider: candidate.provider,
        model: candidate.model,
        rawModel: candidate.rawModel,
        availableEfforts: candidate.availableEfforts,
      }),
  );
}

export interface EvaluatedTierOutcome {
  ok: true;
  effort?: string;
  effortCap?: string;
}

export interface EvaluatedTierFailure {
  ok: false;
  code: string;
  message: string;
}

export type TierEvaluation = EvaluatedTierOutcome | EvaluatedTierFailure;

/**
 * Evaluate a single constraint tier (either personal workspace alone, or combined
 * workspace + shared scoped) for one candidate model.
 */
export function evaluateCandidateConstraintTier(input: {
  role: string;
  risk: RoutingRiskLevel;
  agent: string;
  provider: string;
  model: ReplyModel;
  rawModel: string;
  catalog: ReplyModels;
  explicitEffort?: string;
  allowLongRun: boolean;
  forbidRules: readonly RoutingPreferenceRule[];
  requireRules: readonly RoutingPreferenceRule[];
  requiredEffort?: string;
  capRules: readonly RoutingPreferenceRule[];
  preferredEfforts: readonly string[];
}): TierEvaluation {
  const effortCap = resolveEffortCap(input.capRules, {
    role: input.role,
    agent: input.agent,
    provider: input.provider,
    model: input.model,
  });
  const effortInfo = computeAllowedEfforts(input.model, input.catalog, {
    role: input.role,
    allowLongRun: input.allowLongRun,
    forbidRules: input.forbidRules,
    effortCap,
    agent: input.agent,
    provider: input.provider,
  });

  // P1-2: `require` rules check against `longRunAllowedIds` so non-standard
  // long-run efforts remain gated by `allowLongRun`.
  const failedRequire = findFailedRequireRule(input.requireRules, {
    role: input.role,
    agent: input.agent,
    provider: input.provider,
    model: input.model,
    rawModel: input.rawModel,
    availableEfforts: effortInfo.longRunAllowedIds,
  });
  if (failedRequire) {
    return {
      ok: false,
      code: 'requirement_not_met',
      message: `Candidate does not satisfy ${failedRequire.scope} require rule`,
    };
  }

  const selection = selectEffortForModel(input.model, input.catalog, {
    role: input.role,
    risk: input.risk,
    explicitEffort: input.explicitEffort,
    requiredEffort: input.requiredEffort,
    preferredEfforts: input.preferredEfforts,
    effortCap,
    allowLongRun: input.allowLongRun,
    forbidRules: input.forbidRules,
    agent: input.agent,
    provider: input.provider,
  });
  if (!selection.ok) {
    return { ok: false, code: selection.code, message: selection.message };
  }

  const effortForbid = findForbidViolation(input.forbidRules, {
    role: input.role,
    agent: input.agent,
    provider: input.provider,
    model: input.model,
    rawModel: input.rawModel,
    effort: selection.effort,
  });
  if (effortForbid) {
    return { ok: false, code: 'route_forbidden', message: effortForbid.reason };
  }

  if (input.requiredEffort && selection.effort !== input.requiredEffort) {
    return {
      ok: false,
      code: 'requirement_not_met',
      message: `Resolved effort does not satisfy required effort "${input.requiredEffort}"`,
    };
  }

  return { ok: true, effort: selection.effort, effortCap };
}

/**
 * Determine whether `workspace` has any active constraining rule on the surviving
 * candidates that can legitimately supersede a conflicting lower-priority `scoped` layer.
 */
function ruleHasChannelConstraint(rule: RoutingPreferenceRule): boolean {
  return Boolean(rule.agent || rule.provider || rule.model);
}

export function recordBlockedReason<T extends { code: string; message: string }>(
  current: T | undefined,
  next: T,
): T {
  if (!current) return next;
  if (next.code === 'route_forbidden' && current.code !== 'route_forbidden') return next;
  if (
    next.code === 'requirement_conflict' &&
    current.code !== 'route_forbidden' &&
    current.code !== 'requirement_conflict'
  ) {
    return next;
  }
  return current;
}

export function collectPreferredEfforts(input: {
  role: string;
  agent: string;
  provider: string;
  model: ReplyModel;
  orderedPreferRules: readonly RoutingPreferenceRule[];
  rolePreset?: Pick<RoutingExplicitSelection, 'agent' | 'provider' | 'model' | 'effort'>;
  matchingPolicyEntry?: RoutingPolicyRoleEntry;
}): string[] {
  const preferredEfforts: string[] = [];
  for (const rule of input.orderedPreferRules) {
    if (
      rule.effort &&
      preferenceRuleMatchesCandidate(rule, {
        role: input.role,
        agent: input.agent,
        provider: input.provider,
        model: input.model,
        rawModel: input.model.id,
        ignoreEffort: true,
      })
    ) {
      preferredEfforts.push(rule.effort);
    }
  }
  if (
    input.rolePreset?.effort &&
    (!input.rolePreset.agent || input.rolePreset.agent === input.agent) &&
    (!input.rolePreset.provider ||
      normalizeRoutingProvider(input.rolePreset.provider) === input.provider) &&
    (!input.rolePreset.model || routingModelMatchesId(input.model, input.rolePreset.model))
  ) {
    preferredEfforts.push(input.rolePreset.effort);
  }
  if (input.matchingPolicyEntry?.effort) preferredEfforts.push(input.matchingPolicyEntry.effort);
  return preferredEfforts;
}

/**
 * Reconcile Tier 1 (personal workspace) and Tier 2 (workspace + shared scoped) outcomes.
 *
 * Rules:
 * 1. Same-layer self-conflicts inside `scoped` (e.g. mutually exclusive `require effort`
 *    rules) MUST fail explicitly as `requirement_conflict` unless personal `workspace`
 *    explicitly locks that exact dimension (`workspaceReqEffort`). Unrelated workspace
 *    rules (such as `require agent=A`) never silence a scoped same-layer conflict.
 * 2. Cross-layer conflicts are resolved strictly per conflicting dimension (channel/model
 *    vs effort) while keeping all compatible rules from the scoped layer intact.
 */
export function reconcileConstraintLayers<
  T extends { workspaceOutcome: EvaluatedTierOutcome; combinedOutcome?: TierEvaluation },
>(
  rawCandidates: readonly T[],
  layers: RoutingConstraintLayers,
  workspaceReqEffort: string | undefined,
  scopedReqEffortRes: LayerEffortResolution,
  reevaluateSubset: (
    raw: T,
    subset: {
      requireRules: readonly RoutingPreferenceRule[];
      requiredEffort?: string;
      capRules: readonly RoutingPreferenceRule[];
    },
  ) => TierEvaluation,
):
  | {
      ok: true;
      entries: Array<{ raw: T; outcome: EvaluatedTierOutcome }>;
      scopedOverridden: boolean;
    }
  | { ok: false; code: string; message: string } {
  const hasScopedConstraints =
    layers.scopedRequireRules.length > 0 || layers.scopedCapRules.length > 0;
  if (!hasScopedConstraints) {
    return {
      ok: true,
      entries: rawCandidates.map((raw) => ({ raw, outcome: raw.workspaceOutcome })),
      scopedOverridden: false,
    };
  }

  // 1. Same-layer self-conflict in `scoped` cannot be masked by unrelated workspace rules.
  if (!scopedReqEffortRes.ok && workspaceReqEffort === undefined) {
    return { ok: false, code: scopedReqEffortRes.code, message: scopedReqEffortRes.message };
  }

  const combinedValid = rawCandidates
    .filter((raw): raw is T & { combinedOutcome: EvaluatedTierOutcome } =>
      Boolean(raw.combinedOutcome?.ok),
    )
    .map((raw) => ({ raw, outcome: raw.combinedOutcome }));
  if (combinedValid.length > 0) {
    return { ok: true, entries: combinedValid, scopedOverridden: false };
  }

  // 2. Per-dimension cross-layer conflict resolution:
  //    Only drop the specific scoped dimension that actually conflicts with an active
  //    personal workspace constraint, preserving compatible scoped constraints.
  const wsHasChannel = layers.workspaceRequireRules.some(ruleHasChannelConstraint);
  const anyWorkspaceCap = rawCandidates.some((raw) => Boolean(raw.workspaceOutcome.effortCap));
  const wsHasEffort = Boolean(workspaceReqEffort) || anyWorkspaceCap;

  const scopedChannelOnly = layers.scopedRequireRules
    .filter(ruleHasChannelConstraint)
    .map((r) => ({ ...r, effort: undefined }));
  const scopedEffortOnly = layers.scopedRequireRules
    .filter((r) => Boolean(r.effort))
    .map((r) => ({ ...r, agent: undefined, provider: undefined, model: undefined }));

  const tryOverride = (subset: {
    requireRules: readonly RoutingPreferenceRule[];
    requiredEffort?: string;
    capRules: readonly RoutingPreferenceRule[];
  }): Array<{ raw: T; outcome: EvaluatedTierOutcome }> => {
    const matched: Array<{ raw: T; outcome: EvaluatedTierOutcome }> = [];
    for (const raw of rawCandidates) {
      const res = reevaluateSubset(raw, subset);
      if (res.ok) matched.push({ raw, outcome: res });
    }
    return matched;
  };

  // Try dropping ONLY the conflicting scoped effort dimension (keep scoped channel/model rules).
  if (
    (wsHasEffort && (scopedReqEffortRes.ok ? Boolean(scopedReqEffortRes.effort) : true)) ||
    (wsHasEffort && layers.scopedCapRules.length > 0)
  ) {
    const keepChannel = tryOverride({
      requireRules: [...layers.workspaceRequireRules, ...scopedChannelOnly],
      requiredEffort: workspaceReqEffort,
      capRules: layers.workspaceCapRules,
    });
    if (keepChannel.length > 0) {
      return { ok: true, entries: keepChannel, scopedOverridden: true };
    }
  }

  // Try dropping ONLY the conflicting scoped channel/model dimension (keep scoped effort rules).
  if (wsHasChannel && scopedChannelOnly.length > 0 && scopedReqEffortRes.ok) {
    const keepEffort = tryOverride({
      requireRules: [...layers.workspaceRequireRules, ...scopedEffortOnly],
      requiredEffort: workspaceReqEffort ?? scopedReqEffortRes.effort,
      capRules: [...layers.workspaceCapRules, ...layers.scopedCapRules],
    });
    if (keepEffort.length > 0) {
      return { ok: true, entries: keepEffort, scopedOverridden: true };
    }
  }

  // Both channel and effort dimensions in workspace actively conflict with scoped rules.
  if (
    wsHasChannel &&
    scopedChannelOnly.length > 0 &&
    wsHasEffort &&
    ((scopedReqEffortRes.ok && Boolean(scopedReqEffortRes.effort)) ||
      !scopedReqEffortRes.ok ||
      layers.scopedCapRules.length > 0)
  ) {
    return {
      ok: true,
      entries: rawCandidates.map((raw) => ({ raw, outcome: raw.workspaceOutcome })),
      scopedOverridden: true,
    };
  }

  let scopedFailure: { code: string; message: string } | undefined;
  for (const raw of rawCandidates) {
    if (raw.combinedOutcome && !raw.combinedOutcome.ok) {
      scopedFailure = recordBlockedReason(scopedFailure, {
        code: raw.combinedOutcome.code,
        message: raw.combinedOutcome.message,
      });
    }
  }
  return {
    ok: false,
    code: scopedFailure?.code ?? 'requirement_not_met',
    message: scopedFailure?.message ?? 'No candidate satisfies scoped routing requirements',
  };
}
