import type { TrustDomain } from './providers.ts';
import type { PluginResourceAction } from './plugin-access.ts';
import type {
  RoutingBudget,
  RoutingDecision,
  RoutingExplicitSelection,
  RoutingNeed,
  RoutingOperation,
  RoutingQuotaDeviceSnapshot,
  RoutingRiskLevel,
  RoutingTarget,
} from './routing-schema.ts';

/**
 * Generic, optional read-only quota overview contributor.
 * Plugins that federate per-device quota mirrors may register a provider;
 * core never imports or branches on the registering plugin's identity.
 */
export type PluginQuotaOverviewProvider = (
  request: unknown,
  deviceId?: string,
) => Promise<readonly RoutingQuotaDeviceSnapshot[]> | readonly RoutingQuotaDeviceSnapshot[];

/**
 * Generic, optional scope authorizer and ancestor chain resolver for shared
 * routing preference scopes owned by a session-grouping plugin.
 * Return `undefined` if this authorizer does not own `scope`.
 */
export interface PluginRoutingScopeAuthResult {
  allowed: boolean;
  ancestorScopeIds?: readonly string[];
}

export type PluginRoutingScopeAuthorizer = (
  request: unknown,
  scope: string,
  scopeId: string,
  action: PluginResourceAction,
) => Promise<PluginRoutingScopeAuthResult | undefined> | PluginRoutingScopeAuthResult | undefined;

export interface PluginRouteResolveInput {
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
  target?: RoutingTarget;
  scope?: string;
  scopeId?: string;
  ancestorScopeIds?: readonly string[];
  /** Optional read-only trust domain allowlist (fail-closed when supplied). */
  allowedTrustDomains?: readonly TrustDomain[];
}

export interface PluginRouteDispatchCheckInput {
  role?: string;
  deviceId?: string;
  cwd?: string;
  agent: string;
  provider?: string;
  model?: string;
  effort?: string;
  scope?: string;
  scopeId?: string;
  ancestorScopeIds?: readonly string[];
}
