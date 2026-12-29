import {
  assertServiceTierAllowedInCatalog,
  nativeProviderId,
  PierError,
  type ReplyModels,
  type ReplySettings,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { parseRemote } from './device-hub.ts';
import { FederatedService } from './federated-service.ts';
import { stripEffortSetting } from './provider-models.ts';
import type { ProviderStore } from './provider-store.ts';
import { sanitizeForkModelAndEffort } from './server/fork-settings.ts';

function isExplicitSettingsValidationError(error: unknown): error is PierError {
  return (
    error instanceof PierError &&
    (error.code === 'reply_settings_invalid' ||
      error.code === 'reply_settings_unavailable' ||
      error.code === 'invalid_request' ||
      error.code === 'fork_required' ||
      error.code === 'session_not_found' ||
      error.code === 'device_offline' ||
      error.code === 'device_not_found' ||
      error.code === 'node_upgrade_required')
  );
}

/**
 * Authoritative DeviceNode-side Fork settings sanitization.
 *
 * Fail-closed when `settings.serviceTier` is explicitly requested and the parent
 * session context cannot be read, preventing stale/unsupported tiers from bypassing
 * catalog validation on transient read failures.
 */
export async function sanitizeNodeForkReplySettings(input: {
  service: PierService;
  providers?: ProviderStore;
  sessionId: string;
  settings: ReplySettings | undefined;
}): Promise<ReplySettings | undefined> {
  const { service, providers, sessionId, settings } = input;
  if (!settings?.model && !settings?.effort && !settings?.serviceTier) return settings;

  let sourceDetail: Awaited<ReturnType<PierService['read']>>;
  try {
    sourceDetail = await service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
  } catch (error) {
    if (isExplicitSettingsValidationError(error)) throw error;
    if (settings.serviceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取父会话配置以校验速度档位，请稍后重试。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
      );
    }
    if (
      settings.effort &&
      settings.provider &&
      settings.provider !== nativeProviderId &&
      providers
    ) {
      return providers.sanitizeProxySettings(settings.provider, settings);
    }
    return stripEffortSetting(settings);
  }

  const sourceProviderId =
    sourceDetail.provider ?? sourceDetail.session.provider ?? nativeProviderId;
  const targetProviderId = settings.provider ?? sourceProviderId;
  return sanitizeForkModelAndEffort({
    service,
    providerStore: providers,
    sourceId: sessionId,
    sourceProviderId,
    sourceModel: sourceDetail.replySelection?.model,
    targetAgent: sourceDetail.session.agent,
    targetProviderId,
    targetCwd: sourceDetail.session.cwd,
    crossRuntime: false,
    settings,
  });
}

/**
 * Authoritative DeviceNode-side Send settings sanitization for proxy sessions.
 *
 * Mirrors local `sanitizeLocalProxyEffort` so remote direct sends and drained
 * queued messages enforce identical proxy-catalog `serviceTier` / `effort` rules
 * before `service.prepareSend()` runs.
 */
export async function sanitizeNodeSendReplySettings(input: {
  service: PierService;
  providers?: ProviderStore;
  sessionId: string;
  settings: ReplySettings | undefined;
}): Promise<ReplySettings | undefined> {
  const { service, providers, sessionId, settings } = input;
  if (!settings?.effort && !settings?.serviceTier) return settings;

  let boundProvider: string | undefined;
  let fallbackModel: string | undefined;
  try {
    const detail = await service.read(sessionId, { recentTurns: 1, toolBodies: 'on-demand' });
    boundProvider = detail.provider ?? detail.session.provider;
    fallbackModel = detail.replySelection?.model;
  } catch (error) {
    if (isExplicitSettingsValidationError(error)) throw error;
    if (settings.serviceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取会话配置以校验速度档位，请稍后重试。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
      );
    }
    return stripEffortSetting(settings);
  }

  if (!boundProvider || boundProvider === nativeProviderId) return settings;
  // Let `service.prepareSend()` surface the authoritative `fork_required` error when
  // the caller explicitly attempts to switch providers on an existing session.
  if (settings.provider && settings.provider !== boundProvider) return settings;
  if (!providers) {
    if (settings.serviceTier) {
      throw new PierError(
        'reply_settings_unavailable',
        '无法读取代理通道模型目录，已拒绝未校验的速度档位设置。',
        409,
        undefined,
        { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
      );
    }
    return stripEffortSetting(settings);
  }
  return providers.sanitizeProxySettings(boundProvider, settings, fallbackModel);
}

/**
 * Hub-side pre-enqueue validation for remote daemon-queued messages carrying an
 * explicit `serviceTier`, ensuring invalid/unsupported tiers or empty remote
 * catalogs fail closed (409) BEFORE any queue row is persisted.
 */
export async function validateRemoteQueuedReplySettings(input: {
  service: PierService;
  targetSessionId: string;
  settings: ReplySettings;
}): Promise<void> {
  const { service, targetSessionId, settings } = input;
  if (!settings.serviceTier) return;
  const ref = parseRemote(targetSessionId);
  if (!(service instanceof FederatedService) || !ref) {
    throw new PierError(
      'reply_settings_unavailable',
      '无法读取远程会话目录以校验速度档位。',
      409,
      undefined,
      { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
    );
  }

  let detail: Awaited<ReturnType<PierService['read']>>;
  try {
    detail = await service.read(targetSessionId, { recentTurns: 1, toolBodies: 'on-demand' });
  } catch (error) {
    if (isExplicitSettingsValidationError(error)) throw error;
    throw new PierError(
      'reply_settings_unavailable',
      '无法读取远程会话配置以校验速度档位，请稍后重试。',
      409,
      undefined,
      { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
    );
  }

  const currentProvider = detail.provider ?? detail.session.provider ?? nativeProviderId;
  if (settings.provider && settings.provider !== currentProvider) {
    throw new PierError(
      'fork_required',
      '切换已有会话的模型通道需要 Fork 为新会话，请确认后执行 Fork。',
      409,
    );
  }

  let catalog: ReplyModels;
  try {
    catalog =
      currentProvider !== nativeProviderId
        ? await service.remoteProviderModels(ref.device, currentProvider, false)
        : await service.replyModels(targetSessionId, { refresh: false });
  } catch (error) {
    if (isExplicitSettingsValidationError(error)) throw error;
    throw new PierError(
      'reply_settings_unavailable',
      '无法读取远程模型目录，已拒绝未校验的速度档位设置。',
      409,
      undefined,
      { reason: 'serviceTier', fields: ['serviceTier'], requested: settings },
    );
  }

  assertServiceTierAllowedInCatalog(catalog, settings, detail.replySelection?.model);
}
