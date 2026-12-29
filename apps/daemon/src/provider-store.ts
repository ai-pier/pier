import { existsSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import {
  nativeProviderId,
  PierError,
  providerAllowsAgent,
  providerIdPattern,
  providerWireApis,
  type Agent,
  type LocalQuotaScope,
  type ModelCatalogRead,
  type ProbeProviderDraftInput,
  type ProviderDefaults,
  type ProviderProbeResult,
  type ProviderProfile,
  type ProviderTranslator,
  type ProviderWireApi,
  type ReplyModels,
  type ReplySettings,
  type ResolvedProvider,
  type SessionProviderResolver,
  type UpsertProviderInput,
} from '@ai-pier/core';
import type {
  PluginPrincipal,
  PluginProviderExtensionContribution,
  ProviderExtensionCallContext,
  ProviderExtensionContribution,
} from '@ai-pier/core/runtime';
import {
  buildExtensionCatalogScope,
  invalidateDynamicProviders,
  normalizeExtensionProviderDefinition,
  projectExtensionProfileAsync,
  projectExtensionProfileSync,
  registerDynamicProviderExtension,
} from './plugin-provider-extensions.ts';
import {
  normalizeProvider,
  readRawProviderDefaults,
  readStoredProviders,
  writeProviderDefaults,
  writeStoredProviders,
  type StoredProvider,
} from './provider-config.ts';
import { FencedProviderModelCache } from './provider-model-cache.ts';
import {
  assembleProviderModels,
  providerCatalogScope,
  resolveSanitizedProxyReplySettings,
  resolveValidProviderEffort,
  stripEffortSetting,
  type DiscoveredProviderModel,
} from './provider-models.ts';
import {
  discoverProviderReplyModels,
  executeProviderProbe,
  probeProviderDraft,
  providerCredentialDigest,
  redactResolvedProvider,
  resolveExtensionProviderCredentials,
  toPublicProviderProfile,
  translateResolvedProvider,
  type ExtensionRegistrationMetadata,
  type RegisteredExtensionProvider,
} from './provider-probe.ts';
import { createProviderQuotaReader } from './provider-quota.ts';

export type { ExtensionRegistrationMetadata };

export interface SessionProviderBindings {
  assigned(nativeId: string): string | undefined;
  /** Await before returning a successful launch receipt; durable backends may be asynchronous. */
  remember(nativeId: string, providerId: string, scope?: LocalQuotaScope): void | Promise<void>;
  scope?(nativeId: string): LocalQuotaScope | undefined;
}

const nativeProfile: ProviderProfile = Object.freeze({
  id: nativeProviderId,
  label: '原生（默认）',
  mode: 'native',
  source: 'native',
  hasCredentials: true,
});

const MODEL_CACHE_TTL_MS = 60_000;

export class ProviderStore {
  readonly file: string;
  readonly defaultsFile: string;
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly translators: ProviderTranslator[] = [];
  private readonly extensionProviders = new Map<string, RegisteredExtensionProvider>();
  private readonly extensionClosers: Array<() => Promise<void> | void> = [];
  private readonly modelCache = new FencedProviderModelCache<DiscoveredProviderModel>();
  private daemonOriginProvider?: () => string | undefined;
  private dynamicRevisionSeq = 0;

  constructor(stateDir: string, env: Readonly<NodeJS.ProcessEnv> = process.env) {
    const configured = env.PIER_PROVIDERS_CONFIG;
    if (configured && !isAbsolute(configured))
      throw new Error('PIER_PROVIDERS_CONFIG must be an absolute path');
    this.file = configured ?? join(stateDir, 'providers.json');
    this.defaultsFile = join(dirname(this.file), 'provider-defaults.json');
    this.env = env;
  }

  /** Attach or clear the live daemon loopback origin provider used in extension call contexts. */
  setDaemonOriginProvider(provider?: () => string | undefined) {
    this.daemonOriginProvider = provider;
  }
  buildCallContext(principal?: PluginPrincipal): ProviderExtensionCallContext {
    const daemonOrigin = this.daemonOriginProvider?.();
    return { ...(principal && { principal }), ...(daemonOrigin && { daemonOrigin }) };
  }
  /** Register a protocol translator (reserved hook for cross-wire gateway adaptation). */
  registerTranslator(translator: ProviderTranslator) {
    this.translators.push(translator);
  }

  /** Register providers and/or translators contributed by an installed ProviderExtension. */
  registerExtension(
    extensionId: string,
    contribution: ProviderExtensionContribution,
    metadata?: ExtensionRegistrationMetadata,
  ) {
    if (contribution.close) this.extensionClosers.push(contribution.close);
    for (const translator of contribution.translators ?? []) this.registerTranslator(translator);
    for (const definition of contribution.providers ?? []) {
      const normalized = normalizeExtensionProviderDefinition(definition);
      if (this.extensionProviders.has(normalized.id)) {
        throw new Error('Duplicate extension provider ID: ' + normalized.id);
      }
      this.extensionProviders.set(normalized.id, {
        extensionId,
        normalized,
        definition,
        ...(metadata && { metadata }),
      });
    }
  }

  /** Register in-memory providers/translators from a PierPlugin; returns idempotent unregister. */
  registerDynamicExtension(
    ownerId: string,
    contribution: PluginProviderExtensionContribution,
    onAsyncCloseError?: (pluginId: string, error: unknown) => void,
  ): () => void {
    return registerDynamicProviderExtension(
      {
        extensionProviders: this.extensionProviders,
        translators: this.translators,
        hasStoredProvider: (id) => this.readAll().some((entry) => entry.id === id),
        invalidateModelCache: (id) => this.modelCache.invalidate(id),
        evictModelCache: (id) => this.modelCache.evict(id),
        nextDynamicRevision: () => ++this.dynamicRevisionSeq,
        onAsyncCloseError,
      },
      ownerId,
      contribution,
    );
  }

  modelCacheStats(): { entries: number; generations: number } {
    return { entries: this.modelCache.size, generations: this.modelCache.generationSize };
  }

  /** Invalidate cached provider models and bump dynamic revision for plugin-owned providers. */
  notifyProvidersChanged(providerId?: string, ownerId?: string): void {
    invalidateDynamicProviders(
      this.extensionProviders,
      (id) => this.modelCache.invalidate(id),
      ++this.dynamicRevisionSeq,
      providerId,
      ownerId,
    );
  }

  async close() {
    const closers = this.extensionClosers.splice(0);
    await Promise.allSettled(closers.map((close) => close()));
  }

  private readAll(): StoredProvider[] {
    return readStoredProviders(this.file);
  }

  private activeProxyMap(): Map<string, StoredProvider> {
    const map = new Map<string, StoredProvider>();
    for (const entry of this.readAll()) map.set(entry.id, entry);
    for (const [id, ext] of this.extensionProviders) map.set(id, ext.normalized);
    return map;
  }

  private findProxyEntry(id: string): StoredProvider | undefined {
    return this.extensionProviders.get(id)?.normalized ?? this.readAll().find((i) => i.id === id);
  }

  private pruneDefaultsForProvider(providerId: string, keepWireApi?: ProviderWireApi) {
    if (!existsSync(this.defaultsFile)) return;
    const raw = readRawProviderDefaults(this.defaultsFile);
    let changed = false;
    for (const wireApi of providerWireApis) {
      if (raw[wireApi] === providerId && wireApi !== keepWireApi) {
        delete raw[wireApi];
        changed = true;
      }
    }
    if (changed) writeProviderDefaults(this.defaultsFile, raw);
  }

  getDefaults(): ProviderDefaults {
    const raw = readRawProviderDefaults(this.defaultsFile);
    const active = this.activeProxyMap();
    const valid: ProviderDefaults = {};
    for (const wireApi of providerWireApis) {
      const id = raw[wireApi];
      if (!id) continue;
      const entry = active.get(id);
      if (entry && entry.wireApi === wireApi) valid[wireApi] = id;
    }
    return valid;
  }

  setDefault(providerId: string): ProviderDefaults {
    const id = providerId.trim().toLowerCase();
    if (!providerIdPattern.test(id) || id === nativeProviderId) {
      throw new PierError(
        'invalid_provider',
        '请指定有效的代理模型通道 ID（恢复原生请清除对应协议的默认设置）。',
        400,
      );
    }
    const entry = this.findProxyEntry(id);
    if (!entry) throw new PierError('provider_not_found', `未找到模型通道「${id}」。`, 404);
    return this.setDefaultForWireApi(entry.wireApi, entry.id);
  }

  setDefaultForWireApi(wireApi: ProviderWireApi, providerId: string | null): ProviderDefaults {
    if (!providerWireApis.includes(wireApi))
      throw new PierError('invalid_provider', '不支持的协议类型。', 400);
    const next = this.getDefaults();
    if (
      providerId === null ||
      providerId.trim() === '' ||
      providerId.trim().toLowerCase() === nativeProviderId
    ) {
      delete next[wireApi];
      writeProviderDefaults(this.defaultsFile, next);
      return next;
    }
    const id = providerId.trim().toLowerCase();
    if (!providerIdPattern.test(id))
      throw new PierError('invalid_provider', '通道 ID 格式无效。', 400);
    const entry = this.findProxyEntry(id);
    if (!entry) throw new PierError('provider_not_found', `未找到模型通道「${id}」。`, 404);
    if (entry.wireApi !== wireApi) {
      throw new PierError(
        'provider_wire_mismatch',
        `通道「${entry.label}」使用 ${entry.wireApi} 协议，无法设为 ${wireApi} 协议的默认网关。`,
        409,
      );
    }
    next[wireApi] = entry.id;
    writeProviderDefaults(this.defaultsFile, next);
    return next;
  }

  defaultForWireApis(
    supportedWireApis?: readonly ProviderWireApi[],
    agent?: Agent,
  ): string | undefined {
    if (!supportedWireApis?.length) return undefined;
    const defaults = this.getDefaults();
    const active = this.activeProxyMap();
    for (const wireApi of supportedWireApis) {
      const id = defaults[wireApi];
      if (!id) continue;
      const entry = active.get(id);
      if (!entry || !providerAllowsAgent(entry, agent)) continue;
      return id;
    }
    return undefined;
  }

  private resolveSecret(entry: StoredProvider): string | undefined {
    if (entry.apiKey) return entry.apiKey;
    if (entry.apiKeyEnv) {
      const fromEnv = this.env[entry.apiKeyEnv];
      return fromEnv?.trim() ? fromEnv.trim() : undefined;
    }
    return undefined;
  }

  private toPublic(
    entry: StoredProvider,
    meta: {
      source: 'custom' | 'extension';
      extensionId?: string;
      hasCredentials?: boolean;
      requiresCredentials?: boolean;
    } = { source: 'custom' },
    defaults: ProviderDefaults = {},
  ): ProviderProfile {
    return toPublicProviderProfile(entry, meta, defaults, Boolean(this.resolveSecret(entry)));
  }

  private matchesFilter(
    entry: StoredProvider,
    filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] },
  ) {
    return (
      providerAllowsAgent(entry, filter?.agent) && this.canServe(entry.wireApi, filter?.wireApis)
    );
  }

  canServeWireApi(wireApi: ProviderWireApi, expected: ProviderWireApi): boolean {
    return this.canServe(wireApi, [expected]);
  }

  private canServe(wireApi: ProviderWireApi, expected?: readonly ProviderWireApi[]): boolean {
    if (!expected?.length || expected.includes(wireApi)) return true;
    return this.translators.some(
      (t) => expected.includes(t.fromWireApi) && t.toWireApi === wireApi,
    );
  }

  private customProfiles(
    defaults: ProviderDefaults,
    filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] },
  ): ProviderProfile[] {
    return this.readAll()
      .filter((e) => !this.extensionProviders.has(e.id) && this.matchesFilter(e, filter))
      .map((entry) => this.toPublic(entry, { source: 'custom' }, defaults));
  }

  list(filter?: {
    agent?: Agent;
    wireApis?: readonly ProviderWireApi[];
    principal?: PluginPrincipal;
  }): ProviderProfile[] {
    const defaults = this.getDefaults();
    if (this.extensionProviders.size === 0)
      return [nativeProfile, ...this.customProfiles(defaults, filter)];
    const ctx = this.buildCallContext(filter?.principal);
    const extProfiles = [...this.extensionProviders.values()]
      .filter(({ normalized }) => this.matchesFilter(normalized, filter))
      .map((ext) => projectExtensionProfileSync(ext, defaults, ctx));
    return [nativeProfile, ...extProfiles, ...this.customProfiles(defaults, filter)];
  }

  async listAsync(filter?: {
    agent?: Agent;
    wireApis?: readonly ProviderWireApi[];
    principal?: PluginPrincipal;
  }): Promise<ProviderProfile[]> {
    const defaults = this.getDefaults();
    if (this.extensionProviders.size === 0)
      return [nativeProfile, ...this.customProfiles(defaults, filter)];
    const ctx = this.buildCallContext(filter?.principal);
    const extProfiles = await Promise.all(
      [...this.extensionProviders.values()]
        .filter(({ normalized }) => this.matchesFilter(normalized, filter))
        .map((ext) => projectExtensionProfileAsync(ext, defaults, ctx)),
    );
    return [nativeProfile, ...extProfiles, ...this.customProfiles(defaults, filter)];
  }

  get(id: string, context?: { principal?: PluginPrincipal }): ProviderProfile | undefined {
    if (id === nativeProviderId) return nativeProfile;
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(id);
    if (ext)
      return projectExtensionProfileSync(ext, defaults, this.buildCallContext(context?.principal));
    const found = this.readAll().find((item) => item.id === id);
    return found ? this.toPublic(found, { source: 'custom' }, defaults) : undefined;
  }

  async getAsync(
    id: string,
    context?: { principal?: PluginPrincipal },
  ): Promise<ProviderProfile | undefined> {
    if (id === nativeProviderId) return nativeProfile;
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(id);
    if (ext) {
      return projectExtensionProfileAsync(ext, defaults, this.buildCallContext(context?.principal));
    }
    const found = this.readAll().find((item) => item.id === id);
    return found ? this.toPublic(found, { source: 'custom' }, defaults) : undefined;
  }

  upsert(input: UpsertProviderInput): ProviderProfile {
    const entries = this.readAll();
    const id = input.id.trim().toLowerCase();
    if (this.extensionProviders.has(id)) {
      throw new PierError(
        'extension_managed',
        `通道「${id}」由已安装的扩展提供，不可直接覆盖。`,
        409,
      );
    }
    const existingIndex = entries.findIndex((item) => item.id === id);
    const normalized = normalizeProvider(
      input,
      existingIndex >= 0 ? entries[existingIndex] : undefined,
    );
    if (existingIndex >= 0) entries[existingIndex] = normalized;
    else entries.push(normalized);
    writeStoredProviders(this.file, entries);
    this.pruneDefaultsForProvider(id, normalized.wireApi);
    this.modelCache.invalidate(id);
    return this.toPublic(normalized, { source: 'custom' }, this.getDefaults());
  }

  remove(id: string): boolean {
    if (id === nativeProviderId)
      throw new PierError('invalid_provider', '原生默认通道不可删除。', 400);
    if (this.extensionProviders.has(id))
      throw new PierError(
        'extension_managed',
        `通道「${id}」由已安装的扩展提供，请通过扩展配置卸载。`,
        409,
      );
    const entries = this.readAll();
    const next = entries.filter((item) => item.id !== id);
    if (next.length === entries.length) return false;
    writeStoredProviders(this.file, next);
    this.pruneDefaultsForProvider(id);
    this.modelCache.evict(id);
    return true;
  }

  private async resolveStoredOrExtension(
    providerId: string,
    ctx?: ProviderExtensionCallContext,
  ): Promise<{
    entry: StoredProvider;
    profile: ProviderProfile;
    apiKey?: string;
    extension?: RegisteredExtensionProvider;
  }> {
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(providerId);
    if (ext) return resolveExtensionProviderCredentials(ext, defaults, ctx);
    const found = this.readAll().find((item) => item.id === providerId);
    if (!found) throw new PierError('provider_not_found', `未找到模型通道「${providerId}」。`, 404);
    const apiKey = this.resolveSecret(found);
    return {
      entry: found,
      profile: this.toPublic(
        found,
        { source: 'custom', hasCredentials: Boolean(apiKey) },
        defaults,
      ),
      ...(apiKey && { apiKey }),
    };
  }

  async resolve(
    providerId: string | undefined,
    expectedWireApis?: readonly ProviderWireApi[],
    context?: { principal?: PluginPrincipal },
  ): Promise<ResolvedProvider> {
    if (!providerId || providerId === nativeProviderId) return { profile: nativeProfile };
    const ctx = this.buildCallContext(context?.principal);
    const { entry: found, profile, apiKey } = await this.resolveStoredOrExtension(providerId, ctx);
    if (!found.baseUrl) {
      throw new PierError(
        'provider_unavailable',
        `模型通道「${found.label}」尚未解析出有效的服务地址。`,
        503,
      );
    }
    const resolved = redactResolvedProvider({ profile, ...(apiKey && { apiKey }) });
    if (expectedWireApis?.length && !expectedWireApis.includes(found.wireApi)) {
      return translateResolvedProvider(found, resolved, expectedWireApis, this.translators);
    }
    return resolved;
  }

  async probe(id: string, context?: { principal?: PluginPrincipal }): Promise<ProviderProbeResult> {
    if (id === nativeProviderId) return { ok: true, latencyMs: 0, models: [] };
    const ctx = this.buildCallContext(context?.principal);
    const { entry: found, apiKey, extension } = await this.resolveStoredOrExtension(id, ctx);
    return executeProviderProbe({ id, found, apiKey, extension, modelCache: this.modelCache, ctx });
  }

  async probeDraft(input: ProbeProviderDraftInput): Promise<ProviderProbeResult> {
    return probeProviderDraft(input, this.env, (existingId) => {
      const existing = this.readAll().find((item) => item.id === existingId);
      return existing ? this.resolveSecret(existing) : undefined;
    });
  }

  async replyModels(
    id: string,
    options: {
      refresh?: boolean;
      currentModel?: string;
      currentEffort?: string;
      catalog?: ModelCatalogRead;
      principal?: PluginPrincipal;
    } = {},
  ): Promise<ReplyModels> {
    if (id === nativeProviderId)
      throw new PierError('reply_settings_unavailable', '原生模型列表请从对应运行时读取。', 409);
    const ctx = this.buildCallContext(options.principal);
    const principalId = ctx.principal?.id;
    const resolved = await this.resolveStoredOrExtension(id, ctx);
    const ext = resolved.extension;
    const bypassSharedCatalog = Boolean(ext?.definition.principalScoped && !principalId);
    const load = () =>
      discoverProviderReplyModels({
        found: resolved.entry,
        apiKey: resolved.apiKey,
        extension: ext,
        modelCache: this.modelCache,
        ttlMs: MODEL_CACHE_TTL_MS,
        ctx,
        options: {
          refresh: options.refresh,
          currentModel: options.currentModel,
          currentEffort: options.currentEffort,
          hasCatalog: Boolean(options.catalog && !bypassSharedCatalog),
        },
      });
    if (!options.catalog || bypassSharedCatalog) return load();
    const extScope = buildExtensionCatalogScope(ext);
    const credDigest = providerCredentialDigest(resolved.apiKey, resolved.entry.publicHeaders);
    let data: ReplyModels;
    try {
      data = await options.catalog(
        providerCatalogScope(resolved.entry, this.file, extScope, credDigest, principalId),
        load,
      );
    } catch (error) {
      if (
        error instanceof PierError &&
        error.code === 'model_catalog_unavailable' &&
        (resolved.entry.defaultModel || resolved.entry.models?.length)
      ) {
        return assembleProviderModels(
          resolved.entry,
          [],
          options.currentModel,
          options.currentEffort,
        );
      }
      throw error;
    }
    const activeModel = options.currentModel ?? resolved.entry.defaultModel;
    const validCurrentEffort = resolveValidProviderEffort(data, activeModel, options.currentEffort);
    return {
      ...data,
      current: activeModel
        ? { model: activeModel, ...(validCurrentEffort && { effort: validCurrentEffort }) }
        : undefined,
    };
  }

  async sanitizeProxySettings(
    providerId: string | undefined,
    settings: ReplySettings | undefined,
    fallbackModel?: string,
    context?: { principal?: PluginPrincipal },
  ): Promise<ReplySettings | undefined> {
    const needsCheck = Boolean(settings?.effort || settings?.serviceTier);
    if (!providerId || providerId === nativeProviderId || !needsCheck || !settings) return settings;
    if (!this.findProxyEntry(providerId)) return stripEffortSetting(settings);
    const opts = { refresh: false, ...(context?.principal && { principal: context.principal }) };
    return resolveSanitizedProxyReplySettings({
      loadCatalog: () => this.replyModels(providerId, opts),
      settings,
      fallbackModel,
    });
  }

  quotaReader(context?: { principal?: PluginPrincipal }) {
    return createProviderQuotaReader(
      () => this.list(context?.principal ? { principal: context.principal } : undefined),
      (id) => this.extensionProviders.get(id)?.definition,
      () => this.buildCallContext(context?.principal),
    );
  }

  forSource(bindings: SessionProviderBindings): SessionProviderResolver {
    return {
      list: (filter) => this.list(filter),
      resolve: (providerId, expectedWireApis) => this.resolve(providerId, expectedWireApis),
      models: (providerId, options) => this.replyModels(providerId, options),
      assigned: (nativeId) => bindings.assigned(nativeId),
      remember: (nativeId, providerId, scope) => bindings.remember(nativeId, providerId, scope),
      scope: (nativeId) => bindings.scope?.(nativeId),
    };
  }
}
