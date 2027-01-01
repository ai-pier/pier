import {
  agentIdPattern,
  nativeProviderId,
  normalizeProviderCapabilities,
  normalizeTrustDomain,
  PierError,
  providerIdPattern,
  providerWireApis,
  type ProviderDefaults,
  type ProviderProfile,
  type ProviderTranslator,
} from '@ai-pier/core';
import type {
  ExtensionProviderDefinition,
  PluginProviderExtensionContribution,
  ProviderExtensionCallContext,
} from '@ai-pier/core/plugin';
import { z } from 'zod';
import { validateBaseUrl, validateHeaders, type StoredProvider } from './provider-config.ts';
import {
  DEFAULT_CREDENTIAL_RESOLVE_TIMEOUT_MS,
  extensionRequiresCredentials,
  hasResolvedExtensionCredentials,
  hasResolvedExtensionCredentialsAsync,
} from './provider-credentials.ts';
import { toPublicProviderProfile, type RegisteredExtensionProvider } from './provider-probe.ts';
import type { RegisteredExtensionQuickConfig } from './provider-recommendations.ts';

const tierModel = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[^\x00-\x1f\x7f]+$/)
  .optional();
const modelTiersSchema = z
  .record(
    z.string().regex(agentIdPattern),
    z.strictObject({
      flagship: tierModel,
      balanced: tierModel,
      fast: tierModel,
      referenceUrl: z
        .url({ protocol: /^https$/ })
        .max(1024)
        .optional(),
      referenceDate: z.iso.date().optional(),
    }),
  )
  .optional();

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

/**
 * Normalize an `ExtensionProviderDefinition` into a `StoredProvider` skeleton.
 * Allows omitting static `baseUrl` when `resolveBaseUrl` is supplied.
 */
export function normalizeExtensionProviderDefinition(
  definition: ExtensionProviderDefinition,
): StoredProvider {
  const id = typeof definition.id === 'string' ? definition.id.trim().toLowerCase() : '';
  if (!providerIdPattern.test(id) || id === nativeProviderId) {
    throw new PierError(
      'invalid_provider',
      '通道 ID 须为小写字母/数字/连字符（不可使用 native）。',
      400,
    );
  }
  const label = typeof definition.label === 'string' ? definition.label.trim() : '';
  if (!label || label.length > 80) {
    throw new PierError('invalid_provider', '通道名称不能为空且不超过 80 字。', 400);
  }
  if (!providerWireApis.includes(definition.wireApi)) {
    throw new PierError('invalid_provider', '不支持的协议类型。', 400);
  }
  const hasStaticBaseUrl =
    typeof definition.baseUrl === 'string' && definition.baseUrl.trim().length > 0;
  const hasDynamicBaseUrl = typeof definition.resolveBaseUrl === 'function';
  if (!hasStaticBaseUrl && !hasDynamicBaseUrl) {
    throw new PierError(
      'invalid_provider',
      '扩展通道必须提供有效的 baseUrl 或 resolveBaseUrl。',
      400,
    );
  }
  const baseUrl = hasStaticBaseUrl ? validateBaseUrl(definition.baseUrl!) : '';
  const defaultModel = definition.defaultModel?.trim() || undefined;
  if (defaultModel && (defaultModel.length > 128 || /[\x00-\x1f\x7f]/.test(defaultModel))) {
    throw new PierError('invalid_provider', '默认模型名称无效。', 400);
  }
  const models = definition.models
    ?.map((m) => m.trim())
    .filter((m) => m.length > 0 && m.length <= 128 && !/[\x00-\x1f\x7f]/.test(m));
  const uniqueModels = models?.length ? [...new Set(models)] : undefined;
  const publicHeaders = validateHeaders(definition.publicHeaders);
  const agents = definition.agents?.length
    ? [...new Set(definition.agents.filter((a) => agentIdPattern.test(a)))]
    : undefined;
  const capabilities = normalizeProviderCapabilities(definition.capabilities);
  const trustDomain = normalizeTrustDomain(definition.trustDomain);
  const tiers = modelTiersSchema.safeParse(definition.modelTiers);
  if (!tiers.success) throw new PierError('invalid_provider', '通道模型档位无效。', 400);
  return {
    id,
    label,
    wireApi: definition.wireApi,
    baseUrl,
    ...(defaultModel && { defaultModel }),
    ...(uniqueModels && { models: uniqueModels }),
    ...(publicHeaders && { publicHeaders }),
    ...(agents?.length && { agents }),
    ...(capabilities && { capabilities }),
    ...(trustDomain && { trustDomain }),
    ...(tiers.data && { modelTiers: tiers.data }),
  };
}

/**
 * Synchronously resolve the effective baseUrl for an extension provider.
 * If `resolveBaseUrl` returns a Promise or throws, falls back to static `baseUrl`.
 */
export function resolveExtensionBaseUrlSync(
  ext: RegisteredExtensionProvider,
  ctx?: ProviderExtensionCallContext,
): string {
  if (typeof ext.definition.resolveBaseUrl === 'function') {
    try {
      const candidate = ext.definition.resolveBaseUrl(ctx);
      if (isPromiseLike(candidate)) {
        candidate.then(undefined, () => {});
      } else if (typeof candidate === 'string' && candidate.trim()) {
        return validateBaseUrl(candidate);
      }
    } catch {
      // Fail-closed to static baseUrl (or empty) for sync metadata reads.
    }
  }
  return ext.normalized.baseUrl;
}

/**
 * Asynchronously resolve the effective baseUrl for an extension provider.
 * Dynamic `resolveBaseUrl(ctx)` takes precedence over static `baseUrl` when non-empty.
 */
export async function resolveExtensionBaseUrlAsync(
  ext: RegisteredExtensionProvider,
  ctx?: ProviderExtensionCallContext,
): Promise<string> {
  if (typeof ext.definition.resolveBaseUrl === 'function') {
    const candidate = await ext.definition.resolveBaseUrl(ctx);
    if (typeof candidate === 'string' && candidate.trim()) {
      return validateBaseUrl(candidate);
    }
  }
  return ext.normalized.baseUrl;
}

export function projectExtensionProfileSync(
  ext: RegisteredExtensionProvider,
  defaults: ProviderDefaults,
  ctx?: ProviderExtensionCallContext,
): ProviderProfile {
  const baseUrl = resolveExtensionBaseUrlSync(ext, ctx);
  const entry =
    baseUrl === ext.normalized.baseUrl ? ext.normalized : { ...ext.normalized, baseUrl };
  return toPublicProviderProfile(
    entry,
    {
      source: 'extension',
      extensionId: ext.extensionId,
      hasCredentials: hasResolvedExtensionCredentials(ext.definition, ctx),
      requiresCredentials: extensionRequiresCredentials(ext.definition),
    },
    defaults,
    false,
  );
}

async function resolveExtensionBaseUrlBounded(
  ext: RegisteredExtensionProvider,
  ctx?: ProviderExtensionCallContext,
  timeoutMs: number = DEFAULT_CREDENTIAL_RESOLVE_TIMEOUT_MS,
): Promise<string> {
  if (typeof ext.definition.resolveBaseUrl !== 'function') return ext.normalized.baseUrl;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const pending = resolveExtensionBaseUrlAsync(ext, ctx);
    pending.then(undefined, () => {});
    const resolved = await Promise.race([
      pending,
      new Promise<string>((resolve) => {
        timer = setTimeout(() => resolve(ext.normalized.baseUrl), timeoutMs);
        timer.unref?.();
      }),
    ]);
    return resolved;
  } catch {
    return ext.normalized.baseUrl;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function projectExtensionProfileAsync(
  ext: RegisteredExtensionProvider,
  defaults: ProviderDefaults,
  ctx?: ProviderExtensionCallContext,
): Promise<ProviderProfile> {
  const [baseUrl, hasCredentials] = await Promise.all([
    resolveExtensionBaseUrlBounded(ext, ctx),
    hasResolvedExtensionCredentialsAsync(ext.definition, undefined, ctx),
  ]);
  const entry =
    baseUrl === ext.normalized.baseUrl ? ext.normalized : { ...ext.normalized, baseUrl };
  return toPublicProviderProfile(
    entry,
    {
      source: 'extension',
      extensionId: ext.extensionId,
      hasCredentials,
      requiresCredentials: extensionRequiresCredentials(ext.definition),
    },
    defaults,
    false,
  );
}

export interface DynamicProviderRegistrationTarget {
  readonly extensionProviders: Map<string, RegisteredExtensionProvider>;
  readonly extensionQuickConfigs: RegisteredExtensionQuickConfig[];
  readonly translators: ProviderTranslator[];
  hasStoredProvider(id: string): boolean;
  invalidateModelCache(providerId: string): void;
  evictModelCache(providerId: string): void;
  nextDynamicRevision(): number;
  onAsyncCloseError?(ownerId: string, error: unknown): void;
}

/**
 * Atomically register an in-memory plugin provider extension contribution into `ProviderStore`.
 * - Rejects conflicts with existing extension providers OR disk-stored custom providers.
 * - Rolls back all partial providers/translators on validation or conflict error.
 * - Returns an idempotent unregister function that removes only this registration's entries
 *   and never mutates disk files (`providers.json`, `provider-extensions.json`, defaults).
 */
export function registerDynamicProviderExtension(
  target: DynamicProviderRegistrationTarget,
  ownerId: string,
  contribution: PluginProviderExtensionContribution,
): () => void {
  const token = Symbol(`dynamic-provider:${ownerId}`);
  const extensionId = contribution.id?.trim() ? `${ownerId}:${contribution.id.trim()}` : ownerId;
  const addedProviderIds: string[] = [];
  const addedTranslators: ProviderTranslator[] = [];
  let addedQuickConfig: RegisteredExtensionQuickConfig | undefined;
  const revision = target.nextDynamicRevision();

  try {
    for (const definition of contribution.providers ?? []) {
      const normalized = normalizeExtensionProviderDefinition(definition);
      if (target.extensionProviders.has(normalized.id)) {
        throw new PierError(
          'provider_conflict',
          `动态通道「${normalized.id}」与已注册的扩展通道冲突。`,
          409,
        );
      }
      if (target.hasStoredProvider(normalized.id)) {
        throw new PierError(
          'provider_conflict',
          `动态通道「${normalized.id}」与用户本地已配置的通道冲突，拒绝覆盖。`,
          409,
        );
      }
      target.extensionProviders.set(normalized.id, {
        extensionId,
        ownerId,
        registrationToken: token,
        dynamicRevision: revision,
        normalized,
        definition,
      });
      addedProviderIds.push(normalized.id);
      target.invalidateModelCache(normalized.id);
    }
    for (const translator of contribution.translators ?? []) {
      target.translators.push(translator);
      addedTranslators.push(translator);
    }
    if (contribution.quickConfig) {
      addedQuickConfig = {
        extensionId,
        ownerId,
        registrationToken: token,
        providerIds: [...addedProviderIds],
        quickConfig: contribution.quickConfig,
      };
      target.extensionQuickConfigs.push(addedQuickConfig);
    }
  } catch (error) {
    for (const id of addedProviderIds) {
      const existing = target.extensionProviders.get(id);
      if (existing?.registrationToken === token) {
        target.extensionProviders.delete(id);
        target.invalidateModelCache(id);
      }
    }
    for (const translator of addedTranslators) {
      const idx = target.translators.indexOf(translator);
      if (idx >= 0) target.translators.splice(idx, 1);
    }
    if (addedQuickConfig) {
      const idx = target.extensionQuickConfigs.indexOf(addedQuickConfig);
      if (idx >= 0) target.extensionQuickConfigs.splice(idx, 1);
    }
    throw error;
  }

  let unregistered = false;
  return () => {
    if (unregistered) return;
    unregistered = true;
    for (const id of addedProviderIds) {
      const existing = target.extensionProviders.get(id);
      if (existing?.registrationToken === token) {
        target.extensionProviders.delete(id);
        target.evictModelCache(id);
      }
    }
    for (const translator of addedTranslators) {
      const idx = target.translators.indexOf(translator);
      if (idx >= 0) target.translators.splice(idx, 1);
    }
    if (addedQuickConfig) {
      const idx = target.extensionQuickConfigs.indexOf(addedQuickConfig);
      if (idx >= 0) target.extensionQuickConfigs.splice(idx, 1);
    }
    if (contribution.close) {
      try {
        const result = contribution.close();
        if (isPromiseLike(result)) {
          result.then(undefined, (err) => target.onAsyncCloseError?.(ownerId, err));
        }
      } catch (err) {
        target.onAsyncCloseError?.(ownerId, err);
      }
    }
  };
}

export function buildExtensionCatalogScope(ext: RegisteredExtensionProvider | undefined) {
  if (!ext) return undefined;
  return {
    extensionId: ext.extensionId,
    ...(ext.metadata?.version && { version: ext.metadata.version }),
    ...(ext.metadata?.modulePath && { modulePath: ext.metadata.modulePath }),
    ...(ext.metadata?.moduleMtimeNs && { moduleMtimeNs: ext.metadata.moduleMtimeNs }),
    ...(ext.metadata?.extensionsFile && { extensionsFile: ext.metadata.extensionsFile }),
    ...(ext.metadata?.optionsDigest && { optionsDigest: ext.metadata.optionsDigest }),
    ...(ext.dynamicRevision !== undefined && { dynamicRevision: ext.dynamicRevision }),
  };
}

/**
 * Bump dynamic revisions and invalidate cached model catalogs for all extension
 * providers owned by `ownerId` (or a specific `providerId`).
 */
export function invalidateDynamicProviders(
  extensionProviders: Map<string, RegisteredExtensionProvider>,
  invalidateModelCache: (id: string) => void,
  revision: number,
  providerId?: string,
  ownerId?: string,
): void {
  const normalizedId = providerId?.trim().toLowerCase() || undefined;
  if (normalizedId) {
    const ext = extensionProviders.get(normalizedId);
    if (ext && (!ownerId || ext.ownerId === ownerId)) {
      ext.dynamicRevision = revision;
      invalidateModelCache(normalizedId);
    } else if (!ownerId) {
      invalidateModelCache(normalizedId);
    }
    return;
  }
  for (const [id, ext] of extensionProviders) {
    if (ownerId && ext.ownerId !== ownerId) continue;
    ext.dynamicRevision = revision;
    invalidateModelCache(id);
  }
}
