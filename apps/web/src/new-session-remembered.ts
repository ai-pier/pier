import {
  agentIdPattern,
  findReplyModel,
  nativeProviderId,
  type Agent,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import { sanitizeModelSettingsForCatalog } from './execution-labels.ts';

const lastAgentKey = 'ai-pier.last-agent';
const lastPermissionPrefix = 'ai-pier.last-permission.';
const lastModelPrefix = 'ai-pier.last-model.';
const lastCwdPrefix = 'ai-pier.last-cwd';

export function readLastUsedCwd(deviceId: string): string | undefined {
  try {
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    const value = localStorage.getItem(key)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedCwd(deviceId: string, cwd: string) {
  try {
    const trimmed = cwd.trim();
    if (!trimmed) return;
    const key = deviceId ? `${lastCwdPrefix}.${deviceId}` : lastCwdPrefix;
    localStorage.setItem(key, trimmed);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

export function readLastUsedAgent(): Agent | undefined {
  try {
    const value = localStorage.getItem(lastAgentKey)?.trim();
    return value && agentIdPattern.test(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedAgent(agent: Agent) {
  try {
    if (agent && agentIdPattern.test(agent)) localStorage.setItem(lastAgentKey, agent);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

export function readLastUsedPermission(agent: Agent): string | undefined {
  if (!agent || !agentIdPattern.test(agent)) return undefined;
  try {
    const value = localStorage.getItem(lastPermissionPrefix + agent)?.trim();
    return value || undefined;
  } catch {
    return undefined;
  }
}

export function saveLastUsedPermission(agent: Agent, mode?: string) {
  if (!agent || !agentIdPattern.test(agent)) return;
  try {
    const storageKey = lastPermissionPrefix + agent;
    const trimmed = mode?.trim();
    if (trimmed) localStorage.setItem(storageKey, trimmed);
    else localStorage.removeItem(storageKey);
  } catch {
    /* Ignore restricted storage environments. */
  }
}

function lastModelStorageKey(agent: Agent, providerId = nativeProviderId): string | undefined {
  if (!agent || !agentIdPattern.test(agent)) return undefined;
  const provider = providerId.trim() || nativeProviderId;
  return provider === nativeProviderId
    ? lastModelPrefix + agent
    : `${lastModelPrefix}${agent}.${provider}`;
}

export function readLastUsedModel(
  agent: Agent,
  providerId = nativeProviderId,
): ReplySettings | undefined {
  const storageKey = lastModelStorageKey(agent, providerId);
  if (!storageKey) return undefined;
  try {
    const raw = localStorage.getItem(storageKey);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const model = typeof parsed.model === 'string' ? parsed.model.trim() : '';
    const effort = typeof parsed.effort === 'string' ? parsed.effort.trim() : '';
    const serviceTier = typeof parsed.serviceTier === 'string' ? parsed.serviceTier.trim() : '';
    if (!model && !effort && !serviceTier) return undefined;
    return {
      ...(model && { model }),
      ...(effort && { effort }),
      ...(serviceTier && { serviceTier }),
    };
  } catch {
    return undefined;
  }
}

export function saveLastUsedModel(
  agent: Agent,
  settings: Pick<ReplySettings, 'model' | 'effort' | 'serviceTier'> | undefined,
  providerId = nativeProviderId,
): void {
  const storageKey = lastModelStorageKey(agent, providerId);
  if (!storageKey) return;
  try {
    const model = typeof settings?.model === 'string' ? settings.model.trim() : '';
    const effort = typeof settings?.effort === 'string' ? settings.effort.trim() : '';
    const serviceTier =
      typeof settings?.serviceTier === 'string' ? settings.serviceTier.trim() : '';
    if (!model && !effort && !serviceTier) {
      localStorage.removeItem(storageKey);
      return;
    }
    localStorage.setItem(
      storageKey,
      JSON.stringify({
        ...(model && { model }),
        ...(effort && { effort }),
        ...(serviceTier && { serviceTier }),
      }),
    );
  } catch {
    /* Ignore restricted storage environments. */
  }
}

/**
 * Validate remembered model/effort/serviceTier defaults against an optional cached catalog.
 * Native catalogs are authoritative so obsolete model IDs are dropped, while proxy
 * free-text models are preserved and only unsupported efforts/tiers are stripped.
 */
export function resolveRememberedModelSettings(input: {
  remembered?: Pick<ReplySettings, 'model' | 'effort' | 'serviceTier'>;
  catalog?: Pick<ReplyModels, 'controls' | 'models' | 'current'>;
  isProxy: boolean;
  providerDefaultModel?: string;
}): ReplySettings | undefined {
  const { remembered, catalog, isProxy, providerDefaultModel } = input;
  if (!remembered) return undefined;
  const model = remembered.model?.trim() || undefined;
  const effort = remembered.effort?.trim() || undefined;
  const serviceTier = remembered.serviceTier?.trim() || undefined;
  if (!model && !effort && !serviceTier) return undefined;
  if (!catalog) {
    return {
      ...(model && { model }),
      ...(effort && { effort }),
      ...(serviceTier && { serviceTier }),
    };
  }
  const hasKnownModels = catalog.models.length > 0;
  const validModel =
    !model || isProxy || !hasKnownModels || Boolean(findReplyModel(catalog.models, model))
      ? model
      : undefined;
  const effectiveModelId =
    validModel ??
    providerDefaultModel ??
    catalog.current?.model ??
    catalog.models.find((m) => m.isDefault)?.id;
  const selectedModel = findReplyModel(catalog.models, effectiveModelId);
  const candidate: ReplySettings | undefined =
    validModel || effort || serviceTier
      ? {
          ...(validModel && { model: validModel }),
          ...(effort && { effort }),
          ...(serviceTier && { serviceTier }),
        }
      : undefined;
  return sanitizeModelSettingsForCatalog({
    catalog,
    isProxy,
    selectedModel,
    value: candidate,
  });
}
