import { PierError } from './error.ts';
import type { ReplySettings } from './replies.ts';
import type {
  RoutingBudget,
  RoutingDecision,
  RoutingExplicitSelection,
  RoutingNeed,
  RoutingRiskLevel,
} from './routing-schema.ts';

export const nonInheritableSupervisorEfforts = new Set(['xhigh', 'max', 'ultra', 'persistent']);

export interface OrchestratedRouteHost {
  resolveRoute?: (
    request: unknown,
    input: {
      operation: 'create';
      role?: string;
      risk?: RoutingRiskLevel;
      needs?: readonly RoutingNeed[];
      budget?: RoutingBudget;
      explicit?: RoutingExplicitSelection;
      rolePreset?: Pick<RoutingExplicitSelection, 'agent' | 'provider' | 'model' | 'effort'>;
      inherited?: { agent?: string; provider?: string; model?: string };
      target?: { deviceId?: string; cwd?: string };
      scope?: string;
      scopeId?: string;
      ancestorScopeIds?: readonly string[];
    },
  ) => Promise<RoutingDecision>;
}

/**
 * Single source of truth for coordinator-initiated child session routing resolution.
 * Called ONLY when an orchestrator is creating a delegated child session.
 * Returns a recommended decision, or `undefined` when no model catalog exists on the
 * target runtime (allowing catalog-less fallback while final `forbid` validation still runs).
 * Hard blocks (`route_forbidden`, `requirement_not_met`, `policy_pack_invalid`, etc.) and
 * `needs_observation` propagate as explicit `PierError`s and are never silently bypassed.
 */
export async function resolveOrchestratedChildRoute(
  host: OrchestratedRouteHost,
  request: unknown,
  input: {
    role?: string;
    risk?: RoutingRiskLevel;
    needs?: readonly RoutingNeed[];
    budget?: RoutingBudget;
    explicit?: RoutingExplicitSelection;
    rolePreset?: Pick<RoutingExplicitSelection, 'agent' | 'provider' | 'model' | 'effort'>;
    inherited?: { agent?: string; provider?: string; model?: string };
    deviceId?: string;
    cwd?: string;
    scope?: string;
    scopeId?: string;
    ancestorScopeIds?: readonly string[];
  },
): Promise<RoutingDecision | undefined> {
  if (!host.resolveRoute) return undefined;
  const decision = await host.resolveRoute(request, {
    operation: 'create',
    role: input.role ?? 'work',
    ...(input.risk && { risk: input.risk }),
    ...(input.needs && { needs: input.needs }),
    ...(input.budget && { budget: input.budget }),
    ...(input.explicit && { explicit: input.explicit }),
    ...(input.rolePreset && { rolePreset: input.rolePreset }),
    ...(input.inherited && { inherited: input.inherited }),
    target: {
      ...(input.deviceId && { deviceId: input.deviceId }),
      ...(input.cwd && { cwd: input.cwd }),
    },
    ...(input.scope && { scope: input.scope }),
    ...(input.scopeId && { scopeId: input.scopeId }),
    ...(input.ancestorScopeIds && { ancestorScopeIds: input.ancestorScopeIds }),
  });

  if (decision.status === 'recommended') return decision;
  if (decision.status === 'needs_observation') {
    throw new PierError(
      'needs_observation',
      decision.observationHint ?? '配额状态未验证或已过期，请刷新配额后再派发。',
      409,
    );
  }
  if (decision.status === 'blocked' && decision.reasons[0] !== 'no_available_channel') {
    const code = decision.reasons[0] ?? 'route_blocked';
    const status = code === 'route_forbidden' ? 403 : 409;
    throw new PierError(code, decision.blockedReason ?? '路由约束阻塞派发。', status);
  }
  return undefined;
}

/**
 * Merge explicit caller settings with a recommended routing decision (explicit always wins).
 */
export function mergeRoutedReplySettings(
  explicit: ReplySettings,
  routed?: RoutingDecision,
): ReplySettings {
  const merged: ReplySettings = {};
  if (routed?.status === 'recommended' && routed.settings) {
    if (routed.settings.provider) merged.provider = routed.settings.provider;
    if (routed.settings.model) merged.model = routed.settings.model;
    if (routed.settings.effort) merged.effort = routed.settings.effort;
  }
  return Object.assign(merged, explicit);
}
