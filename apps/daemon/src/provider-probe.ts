import { setTimeout as delay } from 'node:timers/promises';
import { inspect } from 'node:util';
import {
  normalizeEffortKinds,
  normalizeModelServiceTiers,
  normalizeProviderCapabilities,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  normalizeServiceTierId,
  PierError,
  providerWireApis,
  type ProbeProviderDraftInput,
  type ProviderCapabilities,
  type ProviderDefaults,
  type ProviderProbeResult,
  type ProviderProfile,
  type ProviderTranslator,
  type ProviderWireApi,
  type ReplyModels,
  type ResolvedProvider,
} from '@ai-pier/core';
import type {
  ExtensionProviderDefinition,
  ProviderCatalogModel,
  ProviderExtensionCallContext,
} from '@ai-pier/core/runtime';
import { resolveExtensionBaseUrlAsync } from './plugin-provider-extensions.ts';
import {
  envNamePattern,
  validateBaseUrl,
  validateHeaders,
  type StoredProvider,
} from './provider-config.ts';
import { extensionRequiresCredentials } from './provider-credentials.ts';
import type { FencedProviderModelCache } from './provider-model-cache.ts';
import {
  assembleProviderModels,
  hashProviderScopeValue,
  parseDiscoveredProviderModels,
  type DiscoveredProviderModel,
} from './provider-models.ts';

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 10_000;
export const COLD_PROBE_RETRY_DELAY_MS = 200;
const MAX_COLD_TIMEOUT_RETRIES = 1;
const PROBE_TIMEOUT_CODES = new Set([
  'ABORT_ERR',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
]);
const PROBE_TIMEOUT_MESSAGE_PATTERN = /\b(?:timed?\s*out|aborted due to timeout)\b/i;

/**
 * True only when a probe failed due to a timeout before receiving HTTP headers
 * (e.g. cold DNS/TLS/proxy handshake jitter right after daemon restart).
 */
export function isProbeTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth++) {
    const rec = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
    if (rec.name === 'TimeoutError' || rec.name === 'AbortError') return true;
    if (typeof rec.code === 'string' && PROBE_TIMEOUT_CODES.has(rec.code)) return true;
    if (typeof rec.message === 'string' && PROBE_TIMEOUT_MESSAGE_PATTERN.test(rec.message)) {
      return true;
    }
    current = rec.cause;
  }
  return false;
}

/** True when a probe result failed with a timeout and received no HTTP status. */
export function isColdTimeoutProbeResult(result: ProviderProbeResult): boolean {
  return (
    !result.ok &&
    result.status === undefined &&
    typeof result.error === 'string' &&
    PROBE_TIMEOUT_MESSAGE_PATTERN.test(result.error)
  );
}

/**
 * Execute an extension's custom `probe()` with a single bounded short-backoff
 * retry strictly for cold-start timeouts where no HTTP response status arrived.
 * Real HTTP failures (401/403/404/5xx) are returned immediately without retry.
 */
export async function runExtensionProbeWithColdRetry(
  probe: () => Promise<ProviderProbeResult>,
  options: { retryDelayMs?: number; maxTimeoutRetries?: number } = {},
): Promise<ProviderProbeResult> {
  const retryDelayMs = options.retryDelayMs ?? COLD_PROBE_RETRY_DELAY_MS;
  const maxRetries = options.maxTimeoutRetries ?? MAX_COLD_TIMEOUT_RETRIES;
  let result = await probe();
  for (let attempt = 0; attempt < maxRetries && isColdTimeoutProbeResult(result); attempt++) {
    if (retryDelayMs > 0) await delay(retryDelayMs);
    result = await probe();
  }
  return result;
}

export interface ProbeProviderTargetOptions {
  timeoutMs?: number;
  retryDelayMs?: number;
  maxTimeoutRetries?: number;
  fetchFn?: typeof fetch;
}

export async function probeProviderTarget(
  target: {
    wireApi: ProviderWireApi;
    baseUrl: string;
    publicHeaders?: Readonly<Record<string, string>>;
    apiKey?: string;
  },
  options: ProbeProviderTargetOptions = {},
): Promise<ProviderProbeResult & { discovered: DiscoveredProviderModel[] }> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROVIDER_PROBE_TIMEOUT_MS;
  const retryDelayMs = options.retryDelayMs ?? COLD_PROBE_RETRY_DELAY_MS;
  const maxTimeoutRetries = options.maxTimeoutRetries ?? MAX_COLD_TIMEOUT_RETRIES;
  const fetchFn = options.fetchFn ?? fetch;
  const headers: Record<string, string> = {
    Accept: 'application/json',
    ...(target.publicHeaders ?? {}),
  };
  if (target.wireApi === 'anthropic-messages') {
    headers['anthropic-version'] = '2023-06-01';
    if (target.apiKey) {
      headers['x-api-key'] = target.apiKey;
      headers.Authorization = 'Bearer ' + target.apiKey;
    }
  } else if (target.apiKey) {
    headers.Authorization = 'Bearer ' + target.apiKey;
  }
  const base = target.baseUrl.replace(/\/+$/, '');
  const candidates = base.endsWith('/v1')
    ? [base + '/models']
    : [base + '/v1/models', base + '/models'];
  const started = performance.now();
  let lastStatus: number | undefined;
  let lastError: string | undefined;
  for (const probeUrl of candidates) {
    for (let attempt = 0; attempt <= maxTimeoutRetries; attempt++) {
      let response: Response;
      try {
        response = await fetchFn(probeUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        lastError = error instanceof Error ? error.message : '无法连接到代理网关';
        if (attempt < maxTimeoutRetries && isProbeTimeoutError(error)) {
          if (retryDelayMs > 0) await delay(retryDelayMs);
          continue;
        }
        break;
      }
      const latencyMs = Math.round(performance.now() - started);
      lastStatus = response.status;
      if (!response.ok) {
        if (response.status === 401 || response.status === 403) {
          lastError = `鉴权失败（HTTP ${response.status}），请检查 API Key 或环境变量配置`;
        } else if (response.status === 404) {
          lastError = `网关未提供 ${probeUrl}（HTTP 404），请检查 Base URL 路径是否正确`;
        } else {
          lastError = `网关返回 HTTP ${response.status}`;
        }
        if (response.status === 404 && candidates.length > 1 && probeUrl !== candidates.at(-1)) {
          break;
        }
        return {
          ok: false,
          latencyMs,
          status: response.status,
          models: [],
          endpoint: probeUrl,
          discovered: [],
          error: lastError,
        };
      }
      const payload = await response.json().catch(() => ({}));
      const discovered = parseDiscoveredProviderModels(payload);
      return {
        ok: true,
        latencyMs,
        status: response.status,
        models: discovered.map((m) => m.id),
        endpoint: probeUrl,
        discovered,
      };
    }
  }
  return {
    ok: false,
    latencyMs: Math.round(performance.now() - started),
    ...(lastStatus !== undefined && { status: lastStatus }),
    models: [],
    discovered: [],
    error: lastError ?? '无法连接到代理网关',
  };
}

export async function probeProviderDraft(
  input: ProbeProviderDraftInput,
  env: Readonly<NodeJS.ProcessEnv>,
  resolveExistingSecret: (existingId: string) => string | undefined,
): Promise<ProviderProbeResult> {
  if (!providerWireApis.includes(input.wireApi))
    throw new PierError('invalid_provider', '不支持的协议类型。', 400);
  const baseUrl = validateBaseUrl(input.baseUrl);
  const publicHeaders = validateHeaders(input.publicHeaders);
  const apiKeyEnv = input.apiKeyEnv?.trim() || undefined;
  if (apiKeyEnv && !envNamePattern.test(apiKeyEnv))
    throw new PierError('invalid_provider', '环境变量名必须为大写字母、数字或下划线。', 400);
  let apiKey: string | undefined;
  if (input.apiKey?.trim()) {
    if (/[\x00-\x1f\x7f]/.test(input.apiKey))
      throw new PierError('invalid_provider', 'API Key 包含非法控制字符。', 400);
    apiKey = input.apiKey.trim();
  } else if (apiKeyEnv) {
    const fromEnv = env[apiKeyEnv];
    apiKey = fromEnv?.trim() || undefined;
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        models: [],
        error: `当前运行服务环境中未设置环境变量 ${apiKeyEnv}`,
      };
    }
  } else if (input.existingId) {
    apiKey = resolveExistingSecret(input.existingId);
  }
  const { discovered: _discovered, ...result } = await probeProviderTarget({
    wireApi: input.wireApi,
    baseUrl,
    publicHeaders,
    apiKey,
  });
  return result;
}

export function normalizeExtensionCatalogModels(
  customList: readonly ProviderCatalogModel[],
): DiscoveredProviderModel[] {
  return customList
    .filter((item) => typeof item.id === 'string' && item.id.trim().length > 0)
    .map((item) => {
      const modelId = item.id.trim();
      const aliases = Array.isArray(item.aliases)
        ? item.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim())
        : [];
      const efforts = normalizeReplyEfforts(item.efforts);
      const rawDefaultEffort = normalizeReplyEffortId(item.defaultEffort);
      const defaultEffort =
        rawDefaultEffort && efforts.some((entry) => entry.id === rawDefaultEffort)
          ? rawDefaultEffort
          : undefined;
      const effortKinds = normalizeEffortKinds(item.effortKinds, efforts);
      const serviceTiers = normalizeModelServiceTiers(item.serviceTiers);
      const rawDefaultTier = normalizeServiceTierId(item.defaultServiceTier);
      const defaultServiceTier =
        rawDefaultTier && serviceTiers?.some((entry) => entry.id === rawDefaultTier)
          ? rawDefaultTier
          : undefined;
      return {
        id: modelId,
        name: item.name?.trim() || modelId,
        ...(aliases.length && { aliases }),
        ...(efforts.length > 0 && { efforts }),
        ...(defaultEffort && { defaultEffort }),
        ...(effortKinds && { effortKinds }),
        ...(serviceTiers && { serviceTiers }),
        ...(defaultServiceTier && { defaultServiceTier }),
        ...(item.acceptsImages !== undefined && { acceptsImages: item.acceptsImages }),
      };
    });
}

export function providerCredentialDigest(
  apiKey: string | undefined,
  publicHeaders?: Readonly<Record<string, string>>,
): string {
  const sortedHeaders = publicHeaders
    ? Object.entries(publicHeaders).sort(([a], [b]) => a.localeCompare(b))
    : [];
  return hashProviderScopeValue({
    hasKey: Boolean(apiKey),
    key: apiKey ?? '',
    headers: sortedHeaders,
  });
}

export function toPublicProviderProfile(
  entry: StoredProvider,
  meta: {
    source: 'custom' | 'extension';
    extensionId?: string;
    hasCredentials?: boolean;
    requiresCredentials?: boolean;
  },
  defaults: ProviderDefaults,
  hasStoredSecret: boolean,
): ProviderProfile {
  return {
    id: entry.id,
    label: entry.label,
    mode: 'proxy',
    source: meta.source,
    ...(meta.extensionId && { extensionId: meta.extensionId }),
    wireApi: entry.wireApi,
    ...(entry.baseUrl && { baseUrl: entry.baseUrl }),
    ...(entry.defaultModel && { defaultModel: entry.defaultModel }),
    ...(entry.models?.length && { models: entry.models }),
    ...(entry.modelTiers && { modelTiers: entry.modelTiers }),
    ...(entry.publicHeaders && { publicHeaders: entry.publicHeaders }),
    ...(entry.apiKeyEnv && { apiKeyEnv: entry.apiKeyEnv }),
    ...(entry.agents?.length && { agents: entry.agents }),
    ...(entry.capabilities && { capabilities: entry.capabilities }),
    ...(entry.trustDomain && { trustDomain: entry.trustDomain }),
    hasCredentials: meta.hasCredentials ?? hasStoredSecret,
    ...(meta.requiresCredentials && { requiresCredentials: true }),
    isDefault: defaults[entry.wireApi] === entry.id,
  };
}

export function redactResolvedProvider(resolved: ResolvedProvider): ResolvedProvider {
  const { profile, apiKey } = resolved;
  Object.defineProperties(resolved, {
    toJSON: { value: () => ({ profile, hasCredentials: !!apiKey }) },
    [inspect.custom]: { value: () => ({ profile, apiKey: apiKey ? '[redacted]' : undefined }) },
  });
  return resolved;
}

export async function translateResolvedProvider(
  found: StoredProvider,
  resolved: ResolvedProvider,
  expectedWireApis: readonly ProviderWireApi[],
  translators: readonly ProviderTranslator[],
): Promise<ResolvedProvider> {
  const translator = translators.find(
    (t) => expectedWireApis.includes(t.fromWireApi) && t.toWireApi === found.wireApi,
  );
  if (!translator) {
    throw new PierError(
      'provider_wire_mismatch',
      `通道「${found.label}」使用 ${found.wireApi} 协议，与当前 Agent 不兼容，且尚未注册协议转换器。`,
      409,
    );
  }
  const target = await translator.prepare(resolved);
  let translatedCapabilities: ProviderCapabilities | undefined;
  try {
    translatedCapabilities = normalizeProviderCapabilities(target.capabilities);
  } catch (error) {
    await Promise.resolve(target.release?.()).catch(() => undefined);
    throw error;
  }
  const { capabilities: _upstreamCapabilities, ...baseProfile } = resolved.profile;
  return redactResolvedProvider({
    profile: {
      ...baseProfile,
      wireApi: translator.fromWireApi,
      baseUrl: target.baseUrl,
      ...(target.publicHeaders && { publicHeaders: target.publicHeaders }),
      ...(translatedCapabilities && { capabilities: translatedCapabilities }),
    },
    apiKey: target.apiKey ?? resolved.apiKey,
    release: target.release,
  });
}

export interface ExtensionRegistrationMetadata {
  version?: string;
  modulePath?: string;
  moduleMtimeNs?: string;
  extensionsFile?: string;
  optionsDigest?: string;
}

export interface RegisteredExtensionProvider {
  extensionId: string;
  /** Owning plugin ID for in-memory dynamic registrations (absent for static file extensions). */
  ownerId?: string;
  /** Unique token per dynamic registration handle so unregister only removes its own entries. */
  registrationToken?: symbol;
  /** Monotonic revision bumped when the plugin signals model/provider changes. */
  dynamicRevision?: number;
  normalized: StoredProvider;
  definition: ExtensionProviderDefinition;
  metadata?: ExtensionRegistrationMetadata;
}

export async function resolveExtensionProviderCredentials(
  ext: RegisteredExtensionProvider,
  defaults: ProviderDefaults,
  ctx?: ProviderExtensionCallContext,
): Promise<{
  entry: StoredProvider;
  profile: ProviderProfile;
  apiKey?: string;
  extension: RegisteredExtensionProvider;
}> {
  const [resolvedBaseUrl, dynamic] = await Promise.all([
    Promise.resolve().then(() => resolveExtensionBaseUrlAsync(ext, ctx)),
    Promise.resolve().then(() => ext.definition.resolveCredentials?.(ctx)),
  ]);
  const extraHeaders = validateHeaders(dynamic?.publicHeaders);
  const mergedHeaders =
    ext.normalized.publicHeaders || extraHeaders
      ? { ...(ext.normalized.publicHeaders ?? {}), ...(extraHeaders ?? {}) }
      : undefined;
  const apiKey =
    typeof dynamic?.apiKey === 'string' ? dynamic.apiKey.trim() || undefined : undefined;
  if (apiKey && /[\x00-\x1f\x7f]/.test(apiKey))
    throw new PierError('invalid_provider', '扩展返回的 API Key 包含非法控制字符。', 502);
  const entry: StoredProvider = {
    ...ext.normalized,
    baseUrl: resolvedBaseUrl,
    ...(mergedHeaders && { publicHeaders: mergedHeaders }),
  };
  return {
    entry,
    profile: toPublicProviderProfile(
      entry,
      {
        source: 'extension',
        extensionId: ext.extensionId,
        hasCredentials: Boolean(apiKey),
        requiresCredentials: extensionRequiresCredentials(ext.definition),
      },
      defaults,
      false,
    ),
    ...(apiKey && { apiKey }),
    extension: ext,
  };
}

export function providerCacheFingerprint(
  entry: StoredProvider,
  apiKey?: string,
  principalId?: string,
): string {
  return JSON.stringify([
    entry.wireApi,
    entry.baseUrl,
    providerCredentialDigest(apiKey, entry.publicHeaders),
    principalId ?? '',
  ]);
}

export async function discoverProviderReplyModels(input: {
  found: StoredProvider;
  apiKey: string | undefined;
  extension: RegisteredExtensionProvider | undefined;
  modelCache: FencedProviderModelCache<DiscoveredProviderModel>;
  ttlMs: number;
  ctx?: ProviderExtensionCallContext;
  options: {
    refresh?: boolean;
    currentModel?: string;
    currentEffort?: string;
    hasCatalog?: boolean;
  };
}): Promise<ReplyModels> {
  const { found, apiKey, extension, modelCache, ttlMs, ctx, options } = input;
  const id = found.id;
  const principalId = ctx?.principal?.id;
  const bypassCache = Boolean(extension?.definition.principalScoped && !principalId);
  const cacheKey = principalId ? `${id}\0principal:${principalId}` : id;
  const refresh = Boolean(options.refresh || options.hasCatalog || bypassCache);
  const fingerprint = providerCacheFingerprint(found, apiKey, principalId);
  const fresh = !refresh ? modelCache.getFresh(cacheKey, fingerprint, ttlMs) : undefined;
  let upstream: readonly DiscoveredProviderModel[];
  if (fresh) {
    upstream = fresh;
  } else if (extension?.definition.listModels) {
    const generation = bypassCache ? 0 : modelCache.begin(cacheKey);
    const customList = await extension.definition.listModels({ refresh }, ctx);
    const parsed = normalizeExtensionCatalogModels(customList);
    upstream = bypassCache
      ? parsed
      : modelCache.commit(cacheKey, generation, fingerprint, parsed).models;
  } else {
    if (!found.baseUrl) {
      throw new PierError('model_catalog_unavailable', '代理通道尚未解析出有效地址。', 503);
    }
    const generation = bypassCache ? 0 : modelCache.begin(cacheKey);
    const probed = await probeProviderTarget({
      wireApi: found.wireApi,
      baseUrl: found.baseUrl,
      publicHeaders: found.publicHeaders,
      apiKey,
    });
    if (!probed.ok) {
      throw new PierError('model_catalog_unavailable', '无法读取上游模型列表。', 502);
    }
    upstream = bypassCache
      ? probed.discovered
      : modelCache.commit(cacheKey, generation, fingerprint, probed.discovered).models;
  }
  return assembleProviderModels(found, upstream, options.currentModel, options.currentEffort, {
    authoritativeUpstream: true,
  });
}

export async function executeProviderProbe(input: {
  id: string;
  found: StoredProvider;
  apiKey: string | undefined;
  extension: RegisteredExtensionProvider | undefined;
  modelCache: FencedProviderModelCache<DiscoveredProviderModel>;
  ctx?: ProviderExtensionCallContext;
}): Promise<ProviderProbeResult> {
  const { id, found, apiKey, extension, modelCache, ctx } = input;
  const principalId = ctx?.principal?.id;
  const bypassCache = Boolean(extension?.definition.principalScoped && !principalId);
  const cacheKey = principalId ? `${id}\0principal:${principalId}` : id;
  if (extension?.definition.probe) {
    const runExtProbe = () =>
      runExtensionProbeWithColdRetry(() => extension.definition.probe!(ctx));
    if (extension.definition.listModels || bypassCache) return runExtProbe();
    const generation = modelCache.begin(cacheKey);
    const result = await runExtProbe();
    if (result.ok) {
      modelCache.commit(
        cacheKey,
        generation,
        providerCacheFingerprint(found, apiKey, principalId),
        result.models.map((m) => ({ id: m, name: m })),
      );
    }
    return result;
  }
  if (!found.baseUrl) {
    return { ok: false, latencyMs: 0, models: [], error: '代理通道尚未解析出有效地址' };
  }
  const generation = bypassCache ? 0 : modelCache.begin(cacheKey);
  const { discovered, ...result } = await probeProviderTarget({
    wireApi: found.wireApi,
    baseUrl: found.baseUrl,
    publicHeaders: found.publicHeaders,
    apiKey,
  });
  if (result.ok && !bypassCache) {
    modelCache.commit(
      cacheKey,
      generation,
      providerCacheFingerprint(found, apiKey, principalId),
      discovered,
    );
  }
  return result;
}
