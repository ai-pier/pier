import { realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  PierError,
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

function compactSettings(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings) return undefined;
  const next: ReplySettings = {};
  if (settings.provider) next.provider = settings.provider;
  if (settings.model) next.model = settings.model;
  if (settings.effort) next.effort = settings.effort;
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
  if (!settings?.model && !settings?.effort) return settings;
  const { model: _m, effort: _e, ...rest } = settings;
  return compactSettings(rest);
}

function stripModelSetting(settings: ReplySettings | undefined): ReplySettings | undefined {
  if (!settings?.model) return settings;
  const { model: _m, ...rest } = settings;
  return compactSettings(rest);
}

/**
 * Resolve effective permission settings for a Fork (same-runtime or cross-runtime).
 *
 * Security invariants:
 * - Never silently escalate privilege: if a ceiling (read-only lock or restricted
 *   `maxPermissionMode`) or an explicit read-only request cannot be enforced on
 *   the target runtime, reject instead of dropping the restriction.
 * - When the target runtime has no permission-mode control (empty catalog, e.g.
 *   sidecar runtimes without permission tiers) and no restricted ceiling applies,
 *   smoothly omit `permissionMode` instead of rejecting with 409.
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
    const restrictedCeiling = Boolean(
      authorizedViaReadOnlyFork ||
      (targetCeiling && permissionPrivilegeRank(targetCeiling) !== 3) ||
      (requestedMode && isReadOnlyPermissionMode(requestedMode)),
    );
    if (restrictedCeiling) {
      throw new PierError(
        'permission_mode_unavailable',
        '目标运行时不支持权限控制，无法保持只读或受限权限上限。',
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
      if (mapped && isPermissionModeWithinCeiling(mapped, resolvedCeiling)) {
        resolvedMode = mapped;
      } else if (isReadOnlyPermissionMode(resolvedMode)) {
        if (!isReadOnlyPermissionMode(resolvedCeiling)) {
          throw new PierError(
            'permission_mode_unavailable',
            '目标运行时不支持只读权限模式，无法执行只读 Fork。',
            409,
          );
        }
        resolvedMode = resolvedCeiling;
      } else {
        resolvedMode = resolvedCeiling;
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
): ReplySettings | undefined {
  let next: ReplySettings | undefined = settings;
  if (allowModelFallback && next.model && catalog.models.length > 0) {
    if (!findReplyModel(catalog.models, next.model)) {
      next = stripModelSetting(next);
    }
  }
  if (!next?.effort) return next;
  if (catalog.controls?.effort === false) {
    return stripEffortSetting(next);
  }
  if (catalog.models.length === 0) return next;
  const activeModelId =
    next.model ?? catalog.current?.model ?? catalog.models.find((m) => m.isDefault)?.id;
  const activeModel = findReplyModel(catalog.models, activeModelId);
  if (!activeModel) return next;
  const normalizedEffort = normalizeReplyEffortId(next.effort);
  if (normalizedEffort && activeModel.efforts.some((entry) => entry.id === normalizedEffort)) {
    return normalizedEffort === next.effort ? next : { ...next, effort: normalizedEffort };
  }
  if (activeModel.defaultEffort) {
    return { ...next, effort: activeModel.defaultEffort };
  }
  return stripEffortSetting(next);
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
  if (!effective?.model && !effective?.effort) return effective;

  const switchedProvider = !crossRuntime && targetProviderId !== sourceProviderId;
  const allowModelFallback = crossRuntime || switchedProvider;

  if (targetProviderId === nativeProviderId) {
    const targetRuntime = service.runtimeSources().find((rt) => rt.id === targetAgent);
    if (crossRuntime && targetRuntime && targetRuntime.canListModels !== true) {
      return stripModelAndEffort(effective);
    }
    try {
      const catalog = crossRuntime
        ? await service.createModels(targetAgent, targetCwd)
        : await service
            .replyModels(sourceId, { refresh: false })
            .catch(() => service.createModels(targetAgent, targetCwd));
      return sanitizeNativeModelAndEffort(catalog, effective, allowModelFallback);
    } catch (error) {
      const code = error instanceof PierError ? error.code : 'model_catalog_unavailable';
      if (code === 'reply_settings_unavailable') {
        return stripModelAndEffort(effective);
      }
      onWarn?.(code);
      return allowModelFallback ? stripEffortSetting(effective) : effective;
    }
  }

  if (!providerStore) {
    return effective.effort ? stripEffortSetting(effective) : effective;
  }

  const profile = providerStore.get(targetProviderId);
  if (!profile) {
    // Unknown provider ID: leave `provider` intact so the adapter reports provider_not_found cleanly.
    return stripEffortSetting(effective);
  }

  const fallbackModel =
    !crossRuntime && targetProviderId === sourceProviderId ? sourceModel : profile.defaultModel;
  try {
    const catalog = await providerStore.replyModels(targetProviderId, { refresh: false });
    if (allowModelFallback && effective.model && catalog.models.length > 0) {
      if (!findReplyModel(catalog.models, effective.model)) {
        const defaultModel = profile.defaultModel?.trim();
        effective = defaultModel
          ? { ...effective, model: defaultModel }
          : stripModelSetting(effective);
      }
    }
    if (!effective?.effort) return effective;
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
  } catch (error) {
    onWarn?.(error instanceof PierError ? error.code : 'provider_models_unavailable');
    if (allowModelFallback && effective?.model && sourceModel && effective.model === sourceModel) {
      const defaultModel = profile.defaultModel?.trim();
      effective = defaultModel
        ? { ...effective, model: defaultModel }
        : stripModelSetting(effective);
    }
    return stripEffortSetting(effective);
  }
}

function safeRealpath(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the effective working directory for a cross-runtime Fork.
 *
 * - Normalizes symlink-equivalent paths against `boundCwd` so sidecar runtimes
 *   never reject a symlinked alias of their own bound project directory.
 * - When a target runtime is bound to a single workspace (`boundCwd`) and the
 *   source session lives outside it, aligns to `boundCwd` (once authorized) so
 *   switching runtimes does not fail with a 409 directory mismatch.
 */
export function resolveCrossRuntimeForkCwd(input: {
  requestedCwd?: string;
  sourceCwd: string;
  boundCwd?: string;
  authorizeDirectory?: (cwd: string) => void;
}): { cwd: string; alignedToBoundCwd: boolean } {
  const { requestedCwd, sourceCwd, boundCwd, authorizeDirectory } = input;
  const candidate = requestedCwd?.trim() || sourceCwd;
  if (requestedCwd?.trim()) {
    authorizeDirectory?.(candidate);
  }
  if (!boundCwd) {
    return { cwd: candidate, alignedToBoundCwd: false };
  }
  const candidateReal = safeRealpath(candidate);
  const boundReal = safeRealpath(boundCwd);
  if (candidateReal && boundReal) {
    if (candidateReal === boundReal) {
      return { cwd: boundCwd, alignedToBoundCwd: false };
    }
    const prefix = boundReal.endsWith(sep) ? boundReal : boundReal + sep;
    if (candidateReal.startsWith(prefix)) {
      const rel = relative(boundReal, candidateReal);
      return { cwd: join(boundCwd, rel), alignedToBoundCwd: false };
    }
  } else if (candidate === boundCwd) {
    return { cwd: boundCwd, alignedToBoundCwd: false };
  }
  if (requestedCwd?.trim()) {
    // Caller explicitly requested a directory outside boundCwd; let downstream validate/report it.
    return { cwd: candidate, alignedToBoundCwd: false };
  }
  authorizeDirectory?.(boundCwd);
  return { cwd: boundCwd, alignedToBoundCwd: true };
}
