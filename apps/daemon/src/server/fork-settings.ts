import { realpathSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import {
  PierError,
  findReplyModel,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  nativeProviderId,
  normalizeReplyEffortId,
  normalizeServiceTierId,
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
): ReplySettings | undefined {
  let next: ReplySettings | undefined = settings;
  if (allowModelFallback && next.model && catalog.models.length > 0) {
    if (!findReplyModel(catalog.models, next.model)) {
      next = stripModelSetting(next);
    }
  }
  const activeModelId =
    next?.model ?? catalog.current?.model ?? catalog.models.find((m) => m.isDefault)?.id;
  const activeModel =
    catalog.models.length > 0 ? findReplyModel(catalog.models, activeModelId) : undefined;
  if (next?.effort) {
    if (catalog.controls?.effort === false) {
      next = stripEffortSetting(next);
    } else if (activeModel) {
      const normalizedEffort = normalizeReplyEffortId(next.effort);
      if (normalizedEffort && activeModel.efforts.some((entry) => entry.id === normalizedEffort)) {
        next = normalizedEffort === next.effort ? next : { ...next, effort: normalizedEffort };
      } else if (activeModel.defaultEffort) {
        next = { ...next, effort: activeModel.defaultEffort };
      } else {
        next = stripEffortSetting(next);
      }
    }
  }
  if (next?.serviceTier) {
    if (catalog.controls?.serviceTier === false) {
      next = stripServiceTierSetting(next);
    } else if (activeModel) {
      const normalizedTier = normalizeServiceTierId(next.serviceTier);
      if (
        normalizedTier &&
        activeModel.serviceTiers?.some((entry) => entry.id === normalizedTier)
      ) {
        next =
          normalizedTier === next.serviceTier ? next : { ...next, serviceTier: normalizedTier };
      } else if (activeModel.defaultServiceTier) {
        next = { ...next, serviceTier: activeModel.defaultServiceTier };
      } else {
        next = stripServiceTierSetting(next);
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
      if (
        allowModelFallback &&
        effective?.model &&
        sourceModel &&
        effective.model === sourceModel
      ) {
        effective = stripModelSetting(effective);
      }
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

function normalizeLexicalPath(raw: string): string {
  const unified = raw.trim().replace(/\\/g, '/');
  if (!unified) return '';
  const winDrive = /^[A-Za-z]:/.exec(unified);
  const prefix = winDrive ? winDrive[0].toUpperCase() + '/' : unified.startsWith('/') ? '/' : '';
  const body = winDrive ? unified.slice(2) : unified;
  const parts: string[] = [];
  for (const segment of body.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (parts.length > 0) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  if (!prefix) return parts.join('/');
  return parts.length > 0 ? prefix + parts.join('/') : prefix;
}

function isLexicallyWithin(candidate: string, bound: string): boolean {
  const c = normalizeLexicalPath(candidate);
  const b = normalizeLexicalPath(bound);
  if (!c || !b) return false;
  if (c === b) return true;
  const prefix = b.endsWith('/') ? b : b + '/';
  return c.startsWith(prefix);
}

/**
 * Resolve the effective working directory for a cross-runtime Fork.
 *
 * - Local targets normalize symlink-equivalent paths against `boundCwd` via
 *   `realpathSync` so sidecar runtimes never reject symlink aliases.
 * - Remote targets (`isRemote: true`) NEVER inspect the Hub filesystem; they
 *   use pure lexical containment and leave realpath validation to the remote node.
 * - When a target runtime is bound to a single workspace (`boundCwd`) and the
 *   source session lives outside it, aligns to `boundCwd` (once authorized) so
 *   switching runtimes does not fail with a 409 directory mismatch.
 */
export function resolveCrossRuntimeForkCwd(input: {
  requestedCwd?: string;
  sourceCwd: string;
  boundCwd?: string;
  isRemote?: boolean;
  authorizeDirectory?: (cwd: string) => void;
}): { cwd: string; alignedToBoundCwd: boolean } {
  const { requestedCwd, sourceCwd, boundCwd, isRemote = false, authorizeDirectory } = input;
  const candidate = requestedCwd?.trim() || sourceCwd;
  if (requestedCwd?.trim()) {
    authorizeDirectory?.(candidate);
  }
  if (!boundCwd) {
    return { cwd: candidate, alignedToBoundCwd: false };
  }
  if (isRemote) {
    if (isLexicallyWithin(candidate, boundCwd)) {
      return { cwd: candidate, alignedToBoundCwd: false };
    }
    if (requestedCwd?.trim()) {
      return { cwd: candidate, alignedToBoundCwd: false };
    }
    return { cwd: boundCwd, alignedToBoundCwd: true };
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
  maxPermissionMode?: string;
  assertCwdAllowed?: (cwd: string) => void;
}): Promise<{
  cwd: string;
  settings?: ReplySettings;
  maxPermissionMode?: string;
}> {
  const { service, providerStore, agent, isSwitchRuntime, localSourceId, assertCwdAllowed } = input;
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
      settings: effectiveSettings,
    });
  }

  return {
    cwd: effectiveCwd,
    settings: effectiveSettings,
    maxPermissionMode: effectiveMaxMode,
  };
}
