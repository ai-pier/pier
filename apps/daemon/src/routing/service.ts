import {
  nativeProviderId,
  PierError,
  type LocalQuotaService,
  type ReplyModel,
  type ReplyModels,
} from '@ai-pier/core';
import type {
  PluginPrincipal,
  PluginQuotaOverviewProvider,
  PluginResourceAction,
  PluginRouteDispatchCheckInput,
  PluginRouteResolveInput,
  PluginRoutingScopeAuthorizer,
} from '@ai-pier/core/plugin';
import type { PierService } from '@ai-pier/core/service';
import {
  evaluateRoutingDecision,
  findForbidViolation,
  normalizeRoutingProvider,
  type RoutingDecision,
  type RoutingPreferenceAction,
  type RoutingPreferenceRule,
} from '@ai-pier/core/routing';
import { parseRemote } from '../device-hub.ts';
import type { ProviderStore } from '../provider-store.ts';
import type { QuotaExhaustionStore } from '../quota-exhaustion.ts';
import {
  catalogDigest,
  defaultGatewayForRuntime,
  loadAuthorizedChannels,
  loadQuotaDevice,
  loadRuntimeInventory,
  readCreateCatalog,
  resolveCatalogModelAndEffort,
} from './catalog-loader.ts';
import { loadRoutingPolicyPack, type LoadedRoutingPolicy } from './policy-loader.ts';
import type {
  ResetRoutingPreferencesResult,
  RoutingPreferenceScopeRef,
  RoutingPreferenceStoreLike,
} from './preference-store-types.ts';

export interface EffectiveRoutingSelection {
  role?: string;
  agent: string;
  provider: string;
  model?: ReplyModel;
  rawModel?: string;
  effort?: string;
}

export interface RoutingServiceDeps {
  stateDir: string;
  localDeviceId: string;
  service: PierService;
  providerStore: ProviderStore;
  quota?: LocalQuotaService;
  quotaExhaustions?: QuotaExhaustionStore;
  preferenceStore: RoutingPreferenceStoreLike;
  initStore?: () => Promise<void>;
  quotaOverviewProviders: readonly { pluginId: string; provider: PluginQuotaOverviewProvider }[];
  scopeAuthorizers: readonly { pluginId: string; authorizer: PluginRoutingScopeAuthorizer }[];
  getPrincipal: (request: unknown) => PluginPrincipal | undefined;
  resolveSessionOwner?: (sessionId: string) => Promise<string | undefined>;
  isRemoteDevice: (deviceId?: string) => boolean;
  assertDeviceOwner: (request: unknown, deviceId: string) => Promise<void>;
  requireAdmin: (request: unknown) => void;
  clock?: () => number;
}

export interface PreferenceListRequest {
  scope?: string;
  scopeId?: string;
  action?: RoutingPreferenceAction;
  role?: string;
}

export interface PreferenceSetRequest {
  id?: string;
  scope?: string;
  scopeId?: string;
  action: RoutingPreferenceAction;
  role?: string;
  agent?: string;
  provider?: string;
  model?: string;
  effort?: string;
  note?: string;
}

export interface PreferenceResetRequest {
  scope?: string;
  scopeId?: string;
}

export class RoutingService {
  private readonly deps: RoutingServiceDeps;
  private readonly now: () => number;
  private readyPromise?: Promise<void>;

  constructor(deps: RoutingServiceDeps) {
    this.deps = deps;
    this.now = deps.clock ?? Date.now;
  }

  async ensureReady(): Promise<void> {
    if (!this.deps.initStore) return;
    if (!this.readyPromise) {
      this.readyPromise = this.deps.initStore();
    }
    await this.readyPromise;
  }

  async close(): Promise<void> {
    await this.deps.preferenceStore.close();
  }

  private workspaceScopeId(request: unknown, ownerId?: string): string {
    const principal = this.deps.getPrincipal(request);
    if (principal?.role === 'user') return `user:${principal.id}`;
    const trimmedOwner = ownerId?.trim();
    if (trimmedOwner) return `user:${trimmedOwner}`;
    return 'default';
  }

  private actorId(request: unknown): string {
    const principal = this.deps.getPrincipal(request);
    if (!principal) return 'admin';
    return `${principal.role}:${principal.id}`;
  }

  private async authorizeScope(
    request: unknown,
    scope: string,
    scopeId: string,
    action: PluginResourceAction,
  ): Promise<{ ancestorScopeIds: string[] }> {
    if (scope === 'workspace') {
      const expected = this.workspaceScopeId(request);
      if (scopeId !== expected) {
        const principal = this.deps.getPrincipal(request);
        if (principal?.role !== 'admin') {
          throw new PierError('forbidden', '无权访问其他用户的个人路由偏好。', 403);
        }
      }
      return { ancestorScopeIds: [] };
    }

    for (const { authorizer } of this.deps.scopeAuthorizers) {
      const result = await authorizer(request, scope, scopeId, action);
      if (!result) continue;
      if (!result.allowed) {
        throw new PierError('forbidden', '无权访问或修改此作用域的路由偏好。', 403);
      }
      return { ancestorScopeIds: [...(result.ancestorScopeIds ?? [])] };
    }

    const principal = this.deps.getPrincipal(request);
    if (principal && principal.role !== 'admin') {
      throw new PierError('forbidden', '无权访问未授权作用域的路由偏好。', 403);
    }
    return { ancestorScopeIds: [] };
  }

  getPolicyStatus(): LoadedRoutingPolicy {
    return loadRoutingPolicyPack(this.deps.stateDir, this.now());
  }

  private async loadEffectivePreferences(
    request: unknown,
    scope?: string,
    scopeId?: string,
    explicitAncestors?: readonly string[],
    options?: { ownerId?: string; extraScopeRefs?: readonly RoutingPreferenceScopeRef[] },
  ): Promise<{
    workspaceRules: RoutingPreferenceRule[];
    scopedRules: RoutingPreferenceRule[];
    revision: string;
  }> {
    await this.ensureReady();
    const wsScopeId = this.workspaceScopeId(request, options?.ownerId);
    const scopeRefs: RoutingPreferenceScopeRef[] = [{ scope: 'workspace', scopeId: wsScopeId }];
    const extraRefs = options?.extraScopeRefs ?? [];
    let orderedScopedIds: string[] = [];

    if (scope && scope !== 'workspace' && scopeId) {
      const auth = await this.authorizeScope(request, scope, scopeId, 'read');
      orderedScopedIds = [
        scopeId,
        ...(explicitAncestors ?? auth.ancestorScopeIds).filter((id) => id !== scopeId),
      ];
      for (const id of orderedScopedIds) scopeRefs.push({ scope, scopeId: id });
    }
    for (const ref of extraRefs) {
      if (ref.scope === 'workspace') continue;
      if (request) await this.authorizeScope(request, ref.scope, ref.scopeId, 'read');
      if (!scopeRefs.some((s) => s.scope === ref.scope && s.scopeId === ref.scopeId)) {
        scopeRefs.push(ref);
      }
    }

    // Single atomic snapshot read guarantees rules and revision match the exact same point in time.
    const snapshot = await this.deps.preferenceStore.snapshotForScopes(scopeRefs);
    const workspaceRules = snapshot.rules.filter(
      (r) => r.scope === 'workspace' && r.scopeId === wsScopeId,
    );
    const scopedRules = (() => {
      const orderIndex = new Map(orderedScopedIds.map((id, idx) => [id, idx]));
      const extraIndex = new Map(
        extraRefs.map((ref, idx) => [`${ref.scope}:${ref.scopeId}`, orderedScopedIds.length + idx]),
      );
      return snapshot.rules
        .filter(
          (r) =>
            (scope && scope !== 'workspace' && r.scope === scope && orderIndex.has(r.scopeId)) ||
            extraIndex.has(`${r.scope}:${r.scopeId}`),
        )
        .sort((a, b) => {
          const aRank =
            (a.scope === scope ? orderIndex.get(a.scopeId) : undefined) ??
            extraIndex.get(`${a.scope}:${a.scopeId}`) ??
            Number.MAX_SAFE_INTEGER;
          const bRank =
            (b.scope === scope ? orderIndex.get(b.scopeId) : undefined) ??
            extraIndex.get(`${b.scope}:${b.scopeId}`) ??
            Number.MAX_SAFE_INTEGER;
          return (
            aRank - bRank || b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
          );
        });
    })();

    return { workspaceRules, scopedRules, revision: snapshot.revision };
  }

  async recommend(request: unknown, input: PluginRouteResolveInput): Promise<RoutingDecision> {
    await this.ensureReady();
    if ((input.operation === 'reply' || input.operation === 'fork') && !input.target?.sessionId) {
      throw new PierError(
        'invalid_request',
        `Routing operation "${input.operation}" requires target.sessionId.`,
        400,
      );
    }
    const policyState = this.getPolicyStatus();
    const remoteSession = input.target?.sessionId ? parseRemote(input.target.sessionId) : undefined;
    const initialDeviceId =
      input.target?.deviceId?.trim() || remoteSession?.device || this.deps.localDeviceId;
    const {
      workspaceRules,
      scopedRules,
      revision: prefRevision,
    } = await this.loadEffectivePreferences(
      request,
      input.scope,
      input.scopeId,
      input.ancestorScopeIds,
    );

    if (policyState.status === 'invalid' || policyState.status === 'expired') {
      return {
        status: 'blocked',
        reasons: [policyState.status === 'invalid' ? 'policy_pack_invalid' : 'policy_pack_expired'],
        quota: { state: 'unknown', binding: 'none' },
        revision: {
          catalog: 'cat:skipped',
          policy: policyState.revision,
          preference: prefRevision,
        },
        validForSeconds: 0,
        blockedReason: policyState.error,
      };
    }

    let channelResult;
    let quotaDevice;
    if ((input.operation === 'reply' || input.operation === 'fork') && input.target?.sessionId) {
      // P1-1: resolve the existing session's authoritative deviceId before reading quota
      // so remote sessions never fall back to local device quota.
      channelResult = await loadAuthorizedChannels(this.deps, request, input, initialDeviceId);
      const resolvedDeviceId = channelResult.channels[0]?.deviceId ?? initialDeviceId;
      quotaDevice = await loadQuotaDevice(this.deps, request, resolvedDeviceId);
    } else {
      [channelResult, quotaDevice] = await Promise.all([
        loadAuthorizedChannels(this.deps, request, input, initialDeviceId),
        loadQuotaDevice(this.deps, request, initialDeviceId),
      ]);
    }

    const { channels, explicitChannelRejected } = channelResult;
    return evaluateRoutingDecision({
      operation: input.operation,
      role: input.role,
      risk: input.risk,
      needs: input.needs,
      budget: input.budget,
      explicit: input.explicit,
      rolePreset: input.rolePreset,
      inherited: input.inherited,
      channels,
      ...(explicitChannelRejected && { explicitChannelRejected }),
      quotaDevice,
      policy: policyState.status === 'active' ? policyState.policy : undefined,
      workspacePreferences: workspaceRules,
      scopedPreferences: scopedRules,
      revisions: {
        catalog: catalogDigest(channels),
        policy: policyState.revision,
        preference: prefRevision,
      },
      nowMs: this.now(),
    });
  }

  /**
   * Single source of truth for validating a fully resolved `(agent, provider, model, effort)`
   * against all active hard `forbid` rules across personal workspace and shared scopes.
   */
  async validateEffectiveSelection(
    request: unknown,
    selection: EffectiveRoutingSelection,
    scopeOpts?: {
      ownerId?: string;
      scope?: string;
      scopeId?: string;
      ancestorScopeIds?: readonly string[];
      extraScopeRefs?: readonly RoutingPreferenceScopeRef[];
      preloadedForbids?: readonly RoutingPreferenceRule[];
    },
  ): Promise<void> {
    const allForbids =
      scopeOpts?.preloadedForbids ??
      (await (async () => {
        const { workspaceRules, scopedRules } = await this.loadEffectivePreferences(
          request,
          scopeOpts?.scope,
          scopeOpts?.scopeId,
          scopeOpts?.ancestorScopeIds,
          { ownerId: scopeOpts?.ownerId, extraScopeRefs: scopeOpts?.extraScopeRefs },
        );
        return [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
      })());
    if (allForbids.length === 0) return;

    const violation = findForbidViolation(allForbids, {
      role: selection.role,
      agent: selection.agent,
      provider: selection.provider,
      model: selection.model,
      rawModel: selection.rawModel ?? selection.model?.id,
      effort: selection.effort,
    });
    if (violation) {
      throw new PierError('route_forbidden', violation.reason, 403);
    }
  }

  /**
   * Resolve the concrete effective `(agent, provider, model, effort)` for a create/switch
   * dispatch (including default gateway fallback, model alias canonicalization, and default
   * model effort when effort is omitted) and enforce all hard `forbid` rules.
   */
  async resolveAndValidateDispatch(
    request: unknown,
    input: PluginRouteDispatchCheckInput,
  ): Promise<EffectiveRoutingSelection> {
    await this.ensureReady();
    const { workspaceRules, scopedRules } = await this.loadEffectivePreferences(
      request,
      input.scope,
      input.scopeId,
      input.ancestorScopeIds,
    );
    const allForbids = [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
    const targetDeviceId = input.deviceId?.trim() || this.deps.localDeviceId;
    if (allForbids.length === 0) {
      return {
        role: input.role,
        agent: input.agent,
        provider: normalizeRoutingProvider(input.provider),
        rawModel: input.model,
        effort: input.effort,
      };
    }

    let effectiveProvider = input.provider?.trim();
    let catalog: ReplyModels | undefined;
    try {
      const { runtimes, providers, defaults } = await loadRuntimeInventory(
        this.deps,
        request,
        targetDeviceId,
      );
      const runtime = runtimes.find((r) => r.id === input.agent);
      if (!effectiveProvider) {
        effectiveProvider =
          defaultGatewayForRuntime(runtime, providers, defaults) ?? nativeProviderId;
      }
      catalog = await readCreateCatalog(
        this.deps,
        targetDeviceId,
        input.agent,
        effectiveProvider,
        input.cwd,
      );
    } catch {
      effectiveProvider = normalizeRoutingProvider(effectiveProvider);
    }

    const resolved = resolveCatalogModelAndEffort(catalog, {
      explicitModel: input.model,
      explicitEffort: input.effort,
    });
    const selection: EffectiveRoutingSelection = {
      role: input.role,
      agent: input.agent,
      provider: normalizeRoutingProvider(effectiveProvider),
      ...resolved,
    };
    await this.validateEffectiveSelection(request, selection, { preloadedForbids: allForbids });
    return selection;
  }

  /**
   * Final pre-dispatch hard `forbid` gate. Resolves default gateway fallback,
   * model aliases, and default model effort so no indirect path can bypass a
   * personal or scoped `forbid` rule.
   */
  async assertDispatchRouteAllowed(
    request: unknown,
    input: PluginRouteDispatchCheckInput,
  ): Promise<void> {
    await this.resolveAndValidateDispatch(request, input);
  }

  /**
   * Enforce personal workspace & optional bound-scope `forbid` rules on an existing-session
   * follow-up message, fork, or system callback without ever rewriting settings.
   * When invoked without an HTTP request (e.g. system callback), resolves the session's
   * authoritative owner rather than blindly defaulting to `'default'`.
   */
  async assertSessionMessageAllowed(
    request: unknown,
    sessionId: string,
    settings?: { provider?: string; model?: string; effort?: string },
    options?: {
      ownerId?: string;
      scope?: string;
      scopeId?: string;
      ancestorScopeIds?: readonly string[];
      extraScopeRefs?: readonly RoutingPreferenceScopeRef[];
    },
  ): Promise<void> {
    await this.ensureReady();
    const resolvedOwnerId =
      this.deps.getPrincipal(request)?.role === 'user'
        ? undefined
        : (options?.ownerId ?? (await this.deps.resolveSessionOwner?.(sessionId)));
    const { workspaceRules, scopedRules } = await this.loadEffectivePreferences(
      request,
      options?.scope,
      options?.scopeId,
      options?.ancestorScopeIds,
      { ownerId: resolvedOwnerId, extraScopeRefs: options?.extraScopeRefs },
    );
    const allForbids = [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
    if (allForbids.length === 0) return;

    const detail = await this.deps.service.read(sessionId, {
      recentTurns: 1,
      toolBodies: 'on-demand',
    });
    const catalog = await this.deps.service
      .replyModels(sessionId, { refresh: false })
      .catch(() => undefined);
    const effectiveProvider = normalizeRoutingProvider(
      settings?.provider ??
        detail.provider ??
        detail.session.provider ??
        detail.replySelection?.provider ??
        catalog?.current?.provider,
    );
    const resolved = resolveCatalogModelAndEffort(catalog, {
      explicitModel: settings?.model,
      explicitEffort: settings?.effort,
      currentModel: detail.replySelection?.model,
      currentEffort: detail.replySelection?.effort,
    });

    await this.validateEffectiveSelection(
      request,
      {
        agent: detail.session.agent,
        provider: effectiveProvider,
        ...resolved,
      },
      { preloadedForbids: allForbids },
    );
  }

  async listPreferences(
    request: unknown,
    filter: PreferenceListRequest = {},
  ): Promise<{ scope: string; scopeId: string; rules: RoutingPreferenceRule[]; revision: string }> {
    await this.ensureReady();
    const scope = filter.scope?.trim() || 'workspace';
    const scopeId =
      scope === 'workspace'
        ? filter.scopeId?.trim() || this.workspaceScopeId(request)
        : filter.scopeId?.trim() || '';
    if (!scopeId) {
      throw new PierError('invalid_request', `Scope "${scope}" requires scopeId.`, 400);
    }
    await this.authorizeScope(request, scope, scopeId, 'read');
    const snapshot = await this.deps.preferenceStore.snapshotForScopes([{ scope, scopeId }]);
    const rules = snapshot.rules.filter(
      (r) =>
        (!filter.action || r.action === filter.action) &&
        (!filter.role || !r.role || r.role === filter.role),
    );
    return { scope, scopeId, rules, revision: snapshot.revision };
  }

  async setPreference(
    request: unknown,
    input: PreferenceSetRequest,
  ): Promise<{ rule: RoutingPreferenceRule; revision: string }> {
    await this.ensureReady();
    const scope = input.scope?.trim() || 'workspace';
    const scopeId =
      scope === 'workspace'
        ? input.scopeId?.trim() || this.workspaceScopeId(request)
        : input.scopeId?.trim() || '';
    if (!scopeId) {
      throw new PierError('invalid_request', `Scope "${scope}" requires scopeId.`, 400);
    }
    await this.authorizeScope(request, scope, scopeId, 'write');
    return this.deps.preferenceStore.set({
      id: input.id,
      scope,
      scopeId,
      action: input.action,
      role: input.role,
      agent: input.agent,
      provider: input.provider,
      model: input.model,
      effort: input.effort,
      note: input.note,
      updatedBy: this.actorId(request),
      nowIso: new Date(this.now()).toISOString(),
    });
  }

  async deletePreference(
    request: unknown,
    id: string,
  ): Promise<{ deleted: RoutingPreferenceRule; revision: string }> {
    await this.ensureReady();
    const existing = await this.deps.preferenceStore.get(id);
    if (!existing) {
      throw new PierError('preference_not_found', '找不到该路由偏好规则。', 404);
    }
    await this.authorizeScope(request, existing.scope, existing.scopeId, 'write');
    const result = await this.deps.preferenceStore.delete(id);
    if (!result) {
      throw new PierError('preference_not_found', '找不到该路由偏好规则。', 404);
    }
    return result;
  }

  async resetPreferences(
    request: unknown,
    input: PreferenceResetRequest = {},
  ): Promise<ResetRoutingPreferencesResult> {
    await this.ensureReady();
    const scope = input.scope?.trim() || 'workspace';
    const scopeId =
      scope === 'workspace'
        ? input.scopeId?.trim() || this.workspaceScopeId(request)
        : input.scopeId?.trim() || '';
    if (!scopeId) {
      throw new PierError('invalid_request', `Scope "${scope}" requires scopeId.`, 400);
    }
    await this.authorizeScope(request, scope, scopeId, 'write');
    return this.deps.preferenceStore.reset({
      scope,
      scopeId,
      updatedBy: this.actorId(request),
      nowIso: new Date(this.now()).toISOString(),
    });
  }
}
