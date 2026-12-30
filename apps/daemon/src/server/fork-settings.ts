import {
  PierError,
  assertEffortAllowedInCatalog,
  assertServiceTierAllowedInCatalog,
  findReplyModel,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  nativeProviderId,
  normalizeReplyEffortId,
  permissionPrivilegeRank,
  resolveCreationProxyModel,
  resolveInheritedPermissionMode,
  resolvePermissionModeForCeiling,
  type Agent,
  type PermissionMode,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import type { ProviderStore } from '../provider-store.ts';
import { sanitizeProxyReplySettings, stripEffortSetting } from '../provider-models.ts';
import { resolveCrossRuntimeForkCwd } from './fork-cwd.ts';

export { resolveCrossRuntimeForkCwd };

function compactSettings(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings) return undefined;
  const next: ReplySettings = {};
  if (settings.provider) next.provider = settings.provider;
  if (settings.model) next.model = settings.model;
  if (settings.effort) next.effort = settings.effort;
  if (settings.serviceTier) next.serviceTier = settings.serviceTier;
  if (settings.permissionMode) next.permissionMode = settings.permissionMode;
  if (settings.disallowedTools?.length) next.disallowedTools = settings.disallowedTools;
  return Object.keys(next).length > 0 ? next : undefined;
}

function omitSettings(
  settings: ReplySettings | undefined,
  ...keys: Array<'permissionMode' | 'model' | 'effort' | 'serviceTier'>
): ReplySettings | undefined {
  if (!settings || !keys.some((key) => settings[key] !== undefined)) return settings;
  const copy: ReplySettings = { ...settings };
  for (const key of keys) delete copy[key];
  return compactSettings(copy);
}

function findBestDowngradedMode(
  availableModes: readonly PermissionMode[],
  requestedMode: string,
  ceilingMode: string,
): string | undefined {
  let best: { id: string; rank: number } | undefined;
  for (const mode of availableModes) {
    if (mode.requiresConfirmation) continue;
    if (!isPermissionModeWithinCeiling(mode.id, requestedMode)) continue;
    if (!isPermissionModeWithinCeiling(mode.id, ceilingMode)) continue;
    const rank = permissionPrivilegeRank(mode.id);
    if (rank === undefined) continue;
    if (!best || rank > best.rank) {
      best = { id: mode.id, rank };
    }
  }
  return best?.id;
}

function mapModeToCatalog(
  mode: string,
  availableModes: readonly PermissionMode[],
): string | undefined {
  return (
    resolveInheritedPermissionMode(mode, availableModes) ??
    (isReadOnlyPermissionMode(mode)
      ? resolvePermissionModeForCeiling(mode, availableModes)
      : undefined)
  );
}

/**
 * Resolve effective permission settings for a Fork without escalating privilege.
 */
export function resolveForkPermissionSettings(input: {
  settings?: ReplySettings;
  requestedMode?: string;
  targetCeiling?: string;
  availableModes: readonly PermissionMode[];
  crossRuntime: boolean;
  authorizedViaReadOnlyFork: boolean;
}): {
  settings?: ReplySettings;
  effectiveMaxPermissionMode?: string;
} {
  const { settings, availableModes, crossRuntime, authorizedViaReadOnlyFork } = input;
  const requestedMode = input.requestedMode?.trim() || undefined;
  const targetCeiling = input.targetCeiling?.trim() || undefined;

  if (availableModes.length === 0) {
    const restricted = Boolean(
      authorizedViaReadOnlyFork ||
      (targetCeiling && permissionPrivilegeRank(targetCeiling) !== 3) ||
      (requestedMode && permissionPrivilegeRank(requestedMode) !== 3),
    );
    if (restricted) {
      throw new PierError(
        'permission_mode_unavailable',
        '目标运行时不支持权限控制，无法保持只读或受限权限模式。',
        409,
      );
    }
    return {
      settings: omitSettings(settings, 'permissionMode'),
      effectiveMaxPermissionMode: undefined,
    };
  }

  if (targetCeiling) {
    const resolvedCeiling = resolvePermissionModeForCeiling(targetCeiling, availableModes);
    if (!resolvedCeiling) {
      throw new PierError(
        'permission_mode_unavailable',
        '目标运行时不支持满足该权限上限的权限模式。',
        409,
      );
    }
    let resolvedMode: string | undefined = requestedMode;
    if (!resolvedMode) {
      resolvedMode = resolvedCeiling;
    } else if (availableModes.some((mode) => mode.id === resolvedMode)) {
      if (!isPermissionModeWithinCeiling(resolvedMode, resolvedCeiling)) {
        throw new PierError(
          'permission_locked',
          '所选权限模式超出该会话的 maxPermissionMode 上限。',
          403,
        );
      }
    } else {
      const mapped = mapModeToCatalog(resolvedMode, availableModes);
      if (
        mapped &&
        isPermissionModeWithinCeiling(mapped, resolvedMode) &&
        isPermissionModeWithinCeiling(mapped, resolvedCeiling)
      ) {
        resolvedMode = mapped;
      } else {
        const downgraded = findBestDowngradedMode(availableModes, resolvedMode, resolvedCeiling);
        if (!downgraded) {
          throw new PierError(
            'permission_mode_unavailable',
            '目标运行时不支持不高于所选权限的兼容模式，无法在不提权的前提下执行 Fork。',
            409,
          );
        }
        resolvedMode = downgraded;
      }
    }
    return {
      settings: compactSettings({ ...settings, permissionMode: resolvedMode }),
      effectiveMaxPermissionMode: resolvedCeiling,
    };
  }

  if (!requestedMode || availableModes.some((mode) => mode.id === requestedMode)) {
    return { settings };
  }

  const mapped = mapModeToCatalog(requestedMode, availableModes);
  if (mapped) return { settings: compactSettings({ ...settings, permissionMode: mapped }) };
  if (isReadOnlyPermissionMode(requestedMode)) {
    throw new PierError(
      'permission_mode_unavailable',
      '目标运行时不支持只读权限模式，无法执行只读 Fork。',
      409,
    );
  }
  if (crossRuntime) {
    const defaultMode = availableModes.find((mode) => mode.isDefault);
    if (
      defaultMode &&
      !defaultMode.requiresConfirmation &&
      isPermissionModeWithinCeiling(defaultMode.id, requestedMode)
    ) {
      return { settings: omitSettings(settings, 'permissionMode') };
    }
  }
  return { settings };
}

function sanitizeNativeModelAndEffort(
  catalog: ReplyModels,
  settings: ReplySettings,
  allowModelFallback: boolean,
  allowInheritedTierStrip = false,
  allowInheritedEffortStrip = false,
): ReplySettings | undefined {
  let next: ReplySettings | undefined = settings;
  if (allowModelFallback && next.model && catalog.models.length > 0) {
    if (!findReplyModel(catalog.models, next.model)) next = omitSettings(next, 'model');
  }
  const activeModelId =
    next?.model ??
    catalog.current?.model ??
    catalog.models.find((m) => m.isDefault)?.id ??
    (catalog.models.length === 1 ? catalog.models[0]?.id : undefined);
  const activeModel =
    catalog.models.length > 0 ? findReplyModel(catalog.models, activeModelId) : undefined;
  if (next?.effort) {
    if (allowInheritedEffortStrip) {
      if (catalog.controls?.effort === false) {
        next = stripEffortSetting(next);
      } else if (activeModel) {
        const normalizedEffort = normalizeReplyEffortId(next.effort);
        const efforts = Array.isArray(activeModel.efforts) ? activeModel.efforts : [];
        const matched = normalizedEffort
          ? efforts.find((entry) => entry.id.toLowerCase() === normalizedEffort.toLowerCase())
          : undefined;
        next = matched
          ? matched.id === next.effort
            ? next
            : { ...next, effort: matched.id }
          : activeModel.defaultEffort
            ? { ...next, effort: activeModel.defaultEffort }
            : stripEffortSetting(next);
      }
    } else {
      const canonicalEffort = assertEffortAllowedInCatalog(catalog, next);
      if (canonicalEffort && canonicalEffort !== next.effort) {
        next = { ...next, effort: canonicalEffort };
      }
    }
  }
  if (next?.serviceTier) {
    try {
      assertServiceTierAllowedInCatalog(catalog, next);
    } catch (error) {
      if (!allowInheritedTierStrip) throw error;
      next = omitSettings(next, 'serviceTier');
    }
  }
  return next;
}

function assertNoUnverifiedExplicitSettings(
  effective: ReplySettings,
  inheritedServiceTier: boolean,
  inheritedEffort: boolean,
  targetLabel: string,
  cause?: unknown,
): void {
  const unverified =
    effective.serviceTier && !inheritedServiceTier
      ? { reason: 'serviceTier' as const, label: '速度档位' }
      : effective.effort && !inheritedEffort
        ? { reason: 'effort' as const, label: '思考深度' }
        : undefined;
  if (!unverified) return;
  throw cause instanceof PierError && cause.status === 409
    ? cause
    : new PierError(
        'reply_settings_unavailable',
        `无法读取${targetLabel}模型目录，已拒绝未校验的${unverified.label}设置。`,
        409,
        undefined,
        { reason: unverified.reason, fields: [unverified.reason], requested: effective },
      );
}

/**
 * Clean stale/incompatible model and effort settings before dispatching a local Fork.
 * Non-explicit inherited settings may downgrade/strip across runtimes/providers;
 * explicit caller settings fail closed with 409 when unsupported or unverifiable.
 */
export async function sanitizeForkModelAndEffort(input: {
  service: PierService;
  providerStore?: ProviderStore;
  sourceId: string;
  sourceProviderId: string;
  sourceModel?: string;
  explicitModel?: boolean;
  explicitEffort?: boolean;
  explicitServiceTier?: boolean;
  targetAgent: Agent;
  targetProviderId: string;
  targetCwd?: string;
  crossRuntime: boolean;
  settings?: ReplySettings;
  onWarn?: (code: string) => void;
}): Promise<ReplySettings | undefined> {
  const {
    service,
    providerStore,
    sourceId,
    sourceProviderId,
    sourceModel,
    targetAgent,
    targetProviderId,
    targetCwd,
    crossRuntime,
    onWarn,
  } = input;
  let effective = input.settings;
  if (!effective?.model && !effective?.effort && !effective?.serviceTier) return effective;

  const switchedProvider = !crossRuntime && targetProviderId !== sourceProviderId;
  const allowModelFallback = crossRuntime || switchedProvider;
  const explicitModel =
    input.explicitModel ??
    Boolean(effective.model && (!sourceModel || effective.model !== sourceModel));
  const inheritedModel = Boolean(allowModelFallback && effective.model && !explicitModel);
  const explicitEffort = input.explicitEffort ?? effective.effort !== undefined;
  const inheritedEffort = Boolean(allowModelFallback && effective.effort && !explicitEffort);
  const explicitServiceTier = input.explicitServiceTier ?? effective.serviceTier !== undefined;
  const inheritedServiceTier = Boolean(
    allowModelFallback && effective.serviceTier && !explicitServiceTier,
  );

  if (targetProviderId === nativeProviderId) {
    const targetRuntime = service.runtimeSources().find((rt) => rt.id === targetAgent);
    if (crossRuntime && targetRuntime && targetRuntime.canListModels !== true) {
      if (effective.effort && !inheritedEffort) {
        throw new PierError(
          'reply_settings_invalid',
          '目标运行时不支持设置思考深度。',
          409,
          undefined,
          { reason: 'effort', fields: ['effort'], requested: effective },
        );
      }
      if (effective.serviceTier && !inheritedServiceTier) {
        throw new PierError(
          'reply_settings_unavailable',
          '目标运行时由原生客户端管理模型设置，不支持速度档位。',
          409,
          undefined,
          { reason: 'managed', fields: ['serviceTier'], requested: effective },
        );
      }
      return omitSettings(effective, 'model', 'effort', 'serviceTier');
    }
    let catalog: ReplyModels;
    try {
      catalog = crossRuntime
        ? await service.createModels(targetAgent, targetCwd)
        : await service
            .replyModels(sourceId, { refresh: false })
            .catch(() => service.createModels(targetAgent, targetCwd));
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'model_catalog_unavailable';
      assertNoUnverifiedExplicitSettings(
        effective,
        inheritedServiceTier,
        inheritedEffort,
        '目标',
        error,
      );
      if (code === 'reply_settings_unavailable') {
        return omitSettings(effective, 'model', 'effort', 'serviceTier');
      }
      onWarn?.(code);
      if (
        allowModelFallback &&
        effective?.model &&
        sourceModel &&
        effective.model === sourceModel
      ) {
        effective = omitSettings(effective, 'model');
      }
      if (inheritedServiceTier) effective = omitSettings(effective, 'serviceTier');
      return allowModelFallback ? stripEffortSetting(effective) : effective;
    }
    return sanitizeNativeModelAndEffort(
      catalog,
      effective,
      allowModelFallback,
      inheritedServiceTier,
      inheritedEffort,
    );
  }

  if (!providerStore) {
    assertNoUnverifiedExplicitSettings(
      effective,
      inheritedServiceTier,
      inheritedEffort,
      '代理通道',
    );
    const stripped = inheritedServiceTier ? omitSettings(effective, 'serviceTier') : effective;
    return stripped?.effort ? stripEffortSetting(stripped) : stripped;
  }

  const profile = providerStore.get(targetProviderId);
  if (!profile) {
    // Unknown provider ID: leave `provider` intact so the adapter reports provider_not_found cleanly.
    return stripEffortSetting(effective);
  }

  const fallbackModel =
    !crossRuntime && targetProviderId === sourceProviderId ? sourceModel : profile.defaultModel;
  let catalog: ReplyModels;
  try {
    catalog = await providerStore.replyModels(targetProviderId, { refresh: false });
  } catch (error) {
    assertNoUnverifiedExplicitSettings(
      effective,
      inheritedServiceTier,
      inheritedEffort,
      '代理通道',
      error,
    );
    onWarn?.(error instanceof PierError ? error.code : 'provider_models_unavailable');
    if (inheritedModel) {
      const defaultModel = profile.defaultModel?.trim();
      effective = defaultModel
        ? { ...effective, model: defaultModel }
        : omitSettings(effective, 'model');
    }
    if (inheritedServiceTier) effective = omitSettings(effective, 'serviceTier');
    return stripEffortSetting(effective);
  }
  if (inheritedModel && effective.model && catalog.models.length > 0) {
    if (!findReplyModel(catalog.models, effective.model)) {
      const def = resolveCreationProxyModel({
        providerDefaultModel: profile.defaultModel,
        catalog,
      }).model;
      effective = def ? { ...effective, model: def } : omitSettings(effective, 'model');
    }
  }
  if (effective?.serviceTier) {
    try {
      assertServiceTierAllowedInCatalog(catalog, effective, fallbackModel);
    } catch (error) {
      if (inheritedServiceTier) {
        effective = omitSettings(effective, 'serviceTier');
      } else {
        throw error;
      }
    }
  }
  if (!effective?.effort) return effective;
  if (!inheritedEffort) {
    const canonicalEffort = assertEffortAllowedInCatalog(catalog, effective, fallbackModel);
    if (canonicalEffort && canonicalEffort !== effective.effort) {
      effective = { ...effective, effort: canonicalEffort };
    }
    return effective;
  }
  const sanitized = sanitizeProxyReplySettings(catalog, effective, fallbackModel);
  if (sanitized?.effort || !effective.effort) return sanitized;
  // Try falling back to the target model's default effort before stripping.
  const activeModelId =
    sanitized?.model ??
    fallbackModel ??
    catalog.current?.model ??
    catalog.models.find((m) => m.isDefault)?.id;
  const activeModel = findReplyModel(catalog.models, activeModelId);
  if (catalog.controls?.effort === true && activeModel?.defaultEffort) {
    return { ...sanitized, effort: activeModel.defaultEffort };
  }
  return sanitized;
}

export async function fallbackSanitizeForkSettings(input: {
  service: PierService;
  providerStore: ProviderStore;
  sourceId: string;
  targetAgent?: Agent;
  settings?: ReplySettings;
  rawSettings?: ReplySettings;
  principal?: NonNullable<Parameters<ProviderStore['sanitizeProxySettings']>[3]>['principal'];
}): Promise<ReplySettings | undefined> {
  const { service, providerStore, sourceId, targetAgent, settings, rawSettings, principal } = input;
  if (!settings?.effort && !settings?.serviceTier) return settings;
  const explicitProvider = settings.provider;
  if (explicitProvider && explicitProvider !== nativeProviderId) {
    if (rawSettings?.effort === undefined && rawSettings?.serviceTier === undefined) {
      return providerStore.sanitizeProxySettings(explicitProvider, settings, undefined, {
        principal,
      });
    }
    return sanitizeForkModelAndEffort({
      service,
      providerStore,
      sourceId,
      sourceProviderId: explicitProvider,
      targetAgent: targetAgent ?? ('codex' as Agent),
      targetProviderId: explicitProvider,
      crossRuntime: false,
      explicitEffort: rawSettings?.effort !== undefined,
      explicitServiceTier: rawSettings?.serviceTier !== undefined,
      settings,
    });
  }
  return rawSettings?.effort === undefined ? stripEffortSetting(settings) : settings;
}

/** Node-side preparation for cross-runtime switch or permission-locked remote creation. */
export async function prepareNodeCreateSettings(input: {
  service: PierService;
  providerStore?: ProviderStore;
  agent: Agent;
  cwd: string;
  isSwitchRuntime: boolean;
  localSourceId?: string;
  settings?: ReplySettings;
  explicitEffort?: boolean;
  maxPermissionMode?: string;
  assertCwdAllowed?: (cwd: string) => void;
}): Promise<{
  cwd: string;
  settings?: ReplySettings;
  maxPermissionMode?: string;
}> {
  const {
    service,
    providerStore,
    agent,
    isSwitchRuntime,
    localSourceId,
    explicitEffort,
    assertCwdAllowed,
  } = input;
  let effectiveCwd = input.cwd;
  let effectiveSettings = input.settings;
  let effectiveMaxMode = input.maxPermissionMode;
  const targetRuntime = isSwitchRuntime
    ? service.runtimeSources().find((rt) => rt.id === agent && rt.canCreate)
    : undefined;

  if (isSwitchRuntime && targetRuntime?.boundCwd) {
    effectiveCwd = resolveCrossRuntimeForkCwd({
      sourceCwd: input.cwd,
      boundCwd: targetRuntime.boundCwd,
      authorizeDirectory: (dir) => service.authorizeDirectory(dir),
    }).cwd;
    assertCwdAllowed?.(effectiveCwd);
  }

  if (effectiveMaxMode || (isSwitchRuntime && effectiveSettings?.permissionMode)) {
    if (
      effectiveMaxMode &&
      effectiveSettings?.permissionMode &&
      !isPermissionModeWithinCeiling(effectiveSettings.permissionMode, effectiveMaxMode)
    ) {
      throw new PierError(
        'permission_locked',
        '所选权限模式超出该会话的 maxPermissionMode 上限。',
        403,
      );
    }
    const availableModes = await service.permissionModes(agent);
    const resolvedPerms = resolveForkPermissionSettings({
      settings: effectiveSettings,
      requestedMode: effectiveSettings?.permissionMode,
      targetCeiling: effectiveMaxMode,
      availableModes,
      crossRuntime: isSwitchRuntime,
      authorizedViaReadOnlyFork: false,
    });
    effectiveSettings = resolvedPerms.settings;
    effectiveMaxMode = resolvedPerms.effectiveMaxPermissionMode;
  }

  if (
    isSwitchRuntime &&
    (effectiveSettings?.model || effectiveSettings?.effort || effectiveSettings?.serviceTier)
  ) {
    const sourceDetail = localSourceId
      ? await service
          .read(localSourceId, { recentTurns: 1, toolBodies: 'on-demand' })
          .catch(() => undefined)
      : undefined;
    const targetProviderId =
      effectiveSettings.provider ??
      providerStore?.defaultForWireApis(targetRuntime?.supportedWireApis, agent) ??
      nativeProviderId;
    effectiveSettings = await sanitizeForkModelAndEffort({
      service,
      providerStore,
      sourceId: localSourceId ?? '',
      sourceProviderId:
        sourceDetail?.provider ?? sourceDetail?.session.provider ?? nativeProviderId,
      sourceModel: sourceDetail?.replySelection?.model,
      targetAgent: agent,
      targetProviderId,
      targetCwd: effectiveCwd,
      crossRuntime: true,
      ...(explicitEffort !== undefined && { explicitEffort }),
      settings: effectiveSettings,
    });
  }

  return {
    cwd: effectiveCwd,
    settings: effectiveSettings,
    maxPermissionMode: effectiveMaxMode,
  };
}
