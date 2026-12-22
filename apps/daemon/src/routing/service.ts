import {
  findReplyModel,
  nativeProviderId,
  PierError,
  type LocalQuotaService,
  type ReplyModel,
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
import type { ProviderStore } from '../provider-store.ts';
import {
  catalogDigest,
  defaultGatewayForRuntime,
  loadAuthorizedChannels,
  loadQuotaDevice,
  loadRuntimeInventory,
  readCreateCatalog,
} from './catalog-loader.ts';
import { loadRoutingPolicyPack, type LoadedRoutingPolicy } from './policy-loader.ts';
import type {
  ResetRoutingPreferencesResult,
  RoutingPreferenceStoreLike,
} from './preference-store-types.ts';

export interface RoutingServiceDeps {
  stateDir: string;
  localDeviceId: string;
  service: PierService;
  providerStore: ProviderStore;
  quota?: LocalQuotaService;
  preferenceStore: RoutingPreferenceStoreLike;
  initStore?: () => Promise<void>;
  quotaOverviewProviders: readonly { pluginId: string; provider: PluginQuotaOverviewProvider }[];
  scopeAuthorizers: readonly { pluginId: string; authorizer: PluginRoutingScopeAuthorizer }[];
  getPrincipal: (request: unknown) => PluginPrincipal | undefined;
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

  private workspaceScopeId(request: unknown): string {
    const principal = this.deps.getPrincipal(request);
    if (principal?.role === 'user') return `user:${principal.id}`;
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
  ): Promise<{
    workspaceRules: RoutingPreferenceRule[];
    scopedRules: RoutingPreferenceRule[];
    revision: string;
  }> {
    await this.ensureReady();
    const wsScopeId = this.workspaceScopeId(request);
    const scopeRefs: Array<{ scope: string; scopeId: string }> = [
      { scope: 'workspace', scopeId: wsScopeId },
    ];
    let orderedScopedIds: string[] = [];

    if (scope && scope !== 'workspace' && scopeId) {
      const auth = await this.authorizeScope(request, scope, scopeId, 'read');
      orderedScopedIds = [
        scopeId,
        ...(explicitAncestors ?? auth.ancestorScopeIds).filter((id) => id !== scopeId),
      ];
      for (const id of orderedScopedIds) scopeRefs.push({ scope, scopeId: id });
    }

    // Single atomic snapshot read guarantees rules and revision match the exact same point in time.
    const snapshot = await this.deps.preferenceStore.snapshotForScopes(scopeRefs);
    const workspaceRules = snapshot.rules.filter(
      (r) => r.scope === 'workspace' && r.scopeId === wsScopeId,
    );
    const scopedRules =
      scope && scope !== 'workspace' && orderedScopedIds.length > 0
        ? (() => {
            const orderIndex = new Map(orderedScopedIds.map((id, idx) => [id, idx]));
            return snapshot.rules
              .filter((r) => r.scope === scope && orderIndex.has(r.scopeId))
              .sort(
                (a, b) =>
                  (orderIndex.get(a.scopeId) ?? Number.MAX_SAFE_INTEGER) -
                    (orderIndex.get(b.scopeId) ?? Number.MAX_SAFE_INTEGER) ||
                  b.updatedAt.localeCompare(a.updatedAt) ||
                  a.id.localeCompare(b.id),
              );
          })()
        : [];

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
    const targetDeviceId = input.target?.deviceId?.trim() || this.deps.localDeviceId;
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

    const [channels, quotaDevice] = await Promise.all([
      loadAuthorizedChannels(this.deps, request, input, targetDeviceId),
      loadQuotaDevice(this.deps, request, targetDeviceId),
    ]);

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
   * Final pre-dispatch hard `forbid` gate. Resolves default gateway fallback and
   * model aliases to their canonical targets so no indirect path can bypass a
   * personal or scoped `forbid` rule.
   */
  async assertDispatchRouteAllowed(
    request: unknown,
    input: PluginRouteDispatchCheckInput,
  ): Promise<void> {
    await this.ensureReady();
    const { workspaceRules, scopedRules } = await this.loadEffectivePreferences(
      request,
      input.scope,
      input.scopeId,
      input.ancestorScopeIds,
    );
    const allForbids = [...workspaceRules, ...scopedRules].filter((r) => r.action === 'forbid');
    if (allForbids.length === 0) return;

    const targetDeviceId = input.deviceId?.trim() || this.deps.localDeviceId;
    let effectiveProvider = input.provider?.trim();
    let resolvedModel: ReplyModel | undefined;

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
      const catalog = await readCreateCatalog(
        this.deps,
        targetDeviceId,
        input.agent,
        effectiveProvider,
        input.cwd,
      );
      if (catalog && input.model) {
        resolvedModel = findReplyModel(catalog.models, input.model);
      } else if (catalog && !input.model) {
        resolvedModel =
          catalog.models.find((m) => m.isDefault) ??
          findReplyModel(catalog.models, catalog.current?.model);
      }
    } catch {
      effectiveProvider = normalizeRoutingProvider(effectiveProvider);
    }

    const violation = findForbidViolation(allForbids, {
      role: input.role,
      agent: input.agent,
      provider: effectiveProvider ?? nativeProviderId,
      model: resolvedModel,
      rawModel: input.model ?? resolvedModel?.id,
      effort: input.effort,
    });
    if (violation) {
      throw new PierError('route_forbidden', violation.reason, 403);
    }
  }

  /**
   * Enforce personal workspace `forbid` rules on an existing-session follow-up message
   * without ever auto-selecting or rewriting user/session settings.
   */
  async assertSessionMessageAllowed(
    request: unknown,
    sessionId: string,
    settings?: { provider?: string; model?: string; effort?: string },
  ): Promise<void> {
    await this.ensureReady();
    const { workspaceRules } = await this.loadEffectivePreferences(request);
    const forbids = workspaceRules.filter((r) => r.action === 'forbid');
    if (forbids.length === 0) return;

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
    const rawModel = settings?.model ?? detail.replySelection?.model ?? catalog?.current?.model;
    const resolvedModel =
      catalog && rawModel ? findReplyModel(catalog.models, rawModel) : undefined;
    const effectiveEffort =
      settings?.effort ?? detail.replySelection?.effort ?? catalog?.current?.effort;

    const violation = findForbidViolation(forbids, {
      agent: detail.session.agent,
      provider: effectiveProvider,
      model: resolvedModel,
      rawModel: rawModel ?? resolvedModel?.id,
      effort: effectiveEffort,
    });
    if (violation) {
      throw new PierError('route_forbidden', violation.reason, 403);
    }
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
    const rule = await this.deps.preferenceStore.set({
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
    const revision = await this.deps.preferenceStore.revision([{ scope, scopeId }]);
    return { rule, revision };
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
    const deleted = await this.deps.preferenceStore.delete(id);
    if (!deleted) {
      throw new PierError('preference_not_found', '找不到该路由偏好规则。', 404);
    }
    const revision = await this.deps.preferenceStore.revision([
      { scope: deleted.scope, scopeId: deleted.scopeId },
    ]);
    return { deleted, revision };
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
