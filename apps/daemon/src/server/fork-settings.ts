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

function stripPermissionMode(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.permissionMode) return settings;
  const { permissionMode: _dropped, ...rest } = settings;
  return compactSettings(rest);
}

function stripModelAndEffort(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.model && !settings?.effort && !settings?.serviceTier) return settings;
  const { model: _m, effort: _e, serviceTier: _s, ...rest } = settings;
  return compactSettings(rest);
}

function stripServiceTierSetting(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.serviceTier) return settings;
  const { serviceTier: _s, ...rest } = settings;
  return compactSettings(rest);
}

function stripModelSetting(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.model) return settings;
  const { model: _m, ...rest } = settings;
  return compactSettings(rest);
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

/**
 * Resolve effective permission settings for a Fork (same-runtime or cross-runtime).
 *
 * Security invariants:
 * - Never silently escalate privilege: if a ceiling (read-only lock or restricted
 *   `maxPermissionMode`) or any non-full-access explicit mode (rank !== 3) cannot
 *   be enforced on the target runtime, reject or downgrade without ever exceeding
 *   the requested mode or ceiling.
 * - When the target runtime has no permission-mode control (empty catalog, e.g.
 *   sidecar runtimes without permission tiers), only unrestricted / full-access
 *   requests smoothly omit `permissionMode` instead of rejecting with 409.
 * - When switching runtimes with an explicit mode from the source runtime, map
 *   it via `resolveInheritedPermissionMode` without escalating privilege.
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
      settings: stripPermissionMode(settings),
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
      const mapped =
        resolveInheritedPermissionMode(resolvedMode, availableModes) ??
        (isReadOnlyPermissionMode(resolvedMode)
          ? resolvePermissionModeForCeiling(resolvedMode, availableModes)
          : undefined);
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

  if (!requestedMode) {
    return { settings };
  }
  if (availableModes.some((mode) => mode.id === requestedMode)) {
    return { settings };
  }

  const mapped =
    resolveInheritedPermissionMode(requestedMode, availableModes) ??
    (isReadOnlyPermissionMode(requestedMode)
      ? resolvePermissionModeForCeiling(requestedMode, availableModes)
      : undefined);
  if (mapped) {
    return {
      settings: compactSettings({ ...settings, permissionMode: mapped }),
    };
  }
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
      return { settings: stripPermissionMode(settings) };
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
    if (!findReplyModel(catalog.models, next.model)) {
      next = stripModelSetting(next);
    }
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
        if (matched) {
          next = matched.id === next.effort ? next : { ...next, effort: matched.id };
        } else if (activeModel.defaultEffort) {
          next = { ...next, effort: activeModel.defaultEffort };
        } else {
          next = stripEffortSetting(next);
        }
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
      if (allowInheritedTierStrip) {
        next = stripServiceTierSetting(next);
      } else {
        throw error;
      }
    }
  }
  return next;
}

/**
 * Clean stale/incompatible model and effort settings before dispatching a local Fork.
 *
 * - Cross-runtime to a native runtime without model controls strips model/effort
 *   so native-managed runtimes (e.g. sidecars) never reject with 409.
 * - Cross-runtime or cross-provider Fork validates model against the target
 *   catalog (when non-empty) and falls back to the target default rather than
 *   sending a source-channel model straight into a 400/409 failure.
 * - Effort is always validated against the resolved target model catalog
 *   (both proxy and native) and downgraded to the model default or stripped.
 */
export async function sanitizeForkModelAndEffort(input: {
  service: PierService;
  providerStore?: ProviderStore;
  sourceId: string;
  sourceProviderId: string;
  sourceModel?: string;
  /**
   * True when `settings.effort` was explicitly supplied by the caller
   * (defaults to `input.settings?.effort !== undefined`). Only non-explicit
   * inherited efforts may be downgraded/stripped across runtimes/providers;
   * explicit caller efforts must fail closed with 409 when unsupported.
   */
  explicitEffort?: boolean;
  /**
   * True when `settings.serviceTier` was explicitly supplied by the caller
   * (defaults to `input.settings?.serviceTier !== undefined`). Only non-explicit
   * inherited tiers may be stripped across runtimes/providers; explicit tiers
   * must fail closed with 409 when unsupported by the target model.
   */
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
      return stripModelAndEffort(effective);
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
      if (effective.serviceTier && !inheritedServiceTier) {
        throw error instanceof PierError
          ? error
          : new PierError(
              'reply_settings_unavailable',
              '无法读取目标模型目录，已拒绝未校验的速度档位设置。',
              409,
              undefined,
              { reason: 'serviceTier', fields: ['serviceTier'], requested: effective },
            );
      }
      if (code === 'reply_settings_unavailable') {
        if (effective.effort && !inheritedEffort) {
          throw error;
        }
        return stripModelAndEffort(effective);
      }
      onWarn?.(code);
      if (
        allowModelFallback &&
        effective?.model &&
        sourceModel &&
        effective.model === sourceModel
      ) {
        effective = stripModelSetting(effective);
      }
      if (inheritedServiceTier) effective = stripServiceTierSetting(effective);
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
    if (effective.serviceTier && !inheritedServiceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取代理通道模型目录，已拒绝未校验的速度档位设置。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: effective },
      );
    }
    const stripped = inheritedServiceTier ? stripServiceTierSetting(effective) : effective;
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
    if (effective.serviceTier && !inheritedServiceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取代理通道模型目录，已拒绝未校验的速度档位设置。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: effective },
      );
    }
    onWarn?.(error instanceof PierError ? error.code : 'provider_models_unavailable');
    if (allowModelFallback && effective?.model && sourceModel && effective.model === sourceModel) {
      const defaultModel = profile.defaultModel?.trim();
      effective = defaultModel
        ? { ...effective, model: defaultModel }
        : stripModelSetting(effective);
    }
    if (inheritedServiceTier) effective = stripServiceTierSetting(effective);
    return stripEffortSetting(effective);
  }
  if (allowModelFallback && effective.model && catalog.models.length > 0) {
    if (!findReplyModel(catalog.models, effective.model)) {
      const defaultModel = profile.defaultModel?.trim();
      effective = defaultModel
        ? { ...effective, model: defaultModel }
        : stripModelSetting(effective);
    }
  }
  if (effective?.serviceTier) {
    try {
      assertServiceTierAllowedInCatalog(catalog, effective, fallbackModel);
    } catch (error) {
      if (inheritedServiceTier) {
        effective = stripServiceTierSetting(effective);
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

/**
 * Node-side preparation for a cross-runtime switch (`lineageKind === 'switch-runtime'`)
 * or permission-locked remote creation: normalizes `boundCwd` on the node's own
 * filesystem, enforces permission ceilings without escalation, and sanitizes
 * stale model/effort against the node's target runtime/provider catalog.
 */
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
