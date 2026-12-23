import {
  extensionRequiresCredentials,
  hasResolvedExtensionCredentials,
  hasResolvedExtensionCredentialsAsync,
} from './provider-credentials.ts';
import {
  assembleProviderModels,
  parseDiscoveredProviderModels,
  providerCatalogScope,
  resolveValidProviderEffort,
  sanitizeProxyReplySettings,
  stripEffortSetting,
  type DiscoveredProviderModel,
} from './provider-models.ts';
import { FencedProviderModelCache } from './provider-model-cache.ts';
import { createProviderQuotaReader } from './provider-quota.ts';
import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { validateHeaderName, validateHeaderValue } from 'node:http';
import { dirname, isAbsolute, join } from 'node:path';
import { inspect } from 'node:util';
import {
  agentIdPattern,
  normalizeEffortKinds,
  normalizeReplyEffortId,
  normalizeReplyEfforts,
  PierError,
  nativeProviderId,
  providerAllowsAgent,
  providerIdPattern,
  providerWireApis,
  type Agent,
  type LocalQuotaScope,
  type ProbeProviderDraftInput,
  type ProviderDefaults,
  type ProviderProbeResult,
  type ProviderProfile,
  type ProviderTranslator,
  type ProviderWireApi,
  type ReplyModels,
  type ReplySettings,
  type ModelCatalogRead,
  type ResolvedProvider,
  type SessionProviderResolver,
  type UpsertProviderInput,
} from '@ai-pier/core';
import type {
  ExtensionProviderDefinition,
  ProviderExtensionContribution,
} from '@ai-pier/core/runtime';

interface StoredProvider {
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  models?: string[];
  publicHeaders?: Record<string, string>;
  apiKeyEnv?: string;
  apiKey?: string;
  agents?: Agent[];
}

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

const envNamePattern = /^[A-Z_][A-Z0-9_]{1,127}$/;
const secretHeaderPattern = /authorization|cookie|token|(?:^|-)api-key(?:$|-)|secret/i;

function validateBaseUrl(raw: string): string {
  const value = raw.trim();
  if (!value || /[\x00-\x1f\x7f]/.test(value))
    throw new PierError('invalid_provider', '代理地址格式无效。', 400);
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new PierError('invalid_provider', '代理地址必须是有效的 http(s) URL。', 400);
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash)
    throw new PierError(
      'invalid_provider',
      '代理地址仅支持 http/https，且不可在 URL 中嵌入账号密码。',
      400,
    );
  return value.replace(/\/+$/, '');
}

function validateHeaders(
  input: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!input) return undefined;
  const out: Record<string, string> = {};
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(input)) {
    try {
      validateHeaderName(name);
      validateHeaderValue(name, value);
    } catch {
      throw new PierError('invalid_provider', '自定义请求头名称或值无效。', 400);
    }
    const lower = name.toLowerCase();
    if (seen.has(lower)) throw new PierError('invalid_provider', '存在重复的请求头名称。', 400);
    if (secretHeaderPattern.test(name))
      throw new PierError(
        'invalid_provider',
        '敏感凭据请使用 API Key 或环境变量配置，不要写入 publicHeaders。',
        400,
      );
    seen.add(lower);
    out[name] = value;
  }
  return Object.keys(out).length ? out : undefined;
}

function normalizeProvider(input: UpsertProviderInput, existing?: StoredProvider): StoredProvider {
  const id = input.id.trim().toLowerCase();
  if (!providerIdPattern.test(id) || id === nativeProviderId)
    throw new PierError(
      'invalid_provider',
      '通道 ID 须为小写字母/数字/连字符（不可使用 native）。',
      400,
    );
  const label = input.label.trim();
  if (!label || label.length > 80)
    throw new PierError('invalid_provider', '通道名称不能为空且不超过 80 字。', 400);
  if (!providerWireApis.includes(input.wireApi))
    throw new PierError('invalid_provider', '不支持的协议类型。', 400);
  const baseUrl = validateBaseUrl(input.baseUrl);
  const defaultModel = input.defaultModel?.trim() || undefined;
  if (defaultModel && (defaultModel.length > 128 || /[\x00-\x1f\x7f]/.test(defaultModel)))
    throw new PierError('invalid_provider', '默认模型名称无效。', 400);
  const models = input.models
    ?.map((m) => m.trim())
    .filter((m) => m.length > 0 && m.length <= 128 && !/[\x00-\x1f\x7f]/.test(m));
  const uniqueModels = models?.length ? [...new Set(models)] : undefined;
  const publicHeaders = validateHeaders(input.publicHeaders);
  const apiKeyEnv = input.apiKeyEnv?.trim() || undefined;
  if (apiKeyEnv && !envNamePattern.test(apiKeyEnv))
    throw new PierError('invalid_provider', '环境变量名必须为大写字母、数字或下划线。', 400);
  let apiKey: string | undefined;
  if (input.apiKey !== undefined) {
    const trimmed = input.apiKey.trim();
    if (trimmed && /[\x00-\x1f\x7f]/.test(trimmed))
      throw new PierError('invalid_provider', 'API Key 包含非法控制字符。', 400);
    apiKey = trimmed || undefined;
  } else if (!apiKeyEnv) {
    // Preserve existing stored key when editing metadata without re-entering secret.
    apiKey = existing?.apiKey;
  }
  const agents = input.agents?.length
    ? [...new Set(input.agents.filter((a) => agentIdPattern.test(a)))]
    : undefined;
  return {
    id,
    label,
    wireApi: input.wireApi,
    baseUrl,
    ...(defaultModel && { defaultModel }),
    ...(uniqueModels && { models: uniqueModels }),
    ...(publicHeaders && { publicHeaders }),
    ...(apiKeyEnv && { apiKeyEnv }),
    ...(apiKey && { apiKey }),
    ...(agents?.length && { agents }),
  };
}

const MODEL_CACHE_TTL_MS = 60_000;

type DiscoveredModel = DiscoveredProviderModel;

interface RegisteredExtensionProvider {
  extensionId: string;
  normalized: StoredProvider;
  definition: ExtensionProviderDefinition;
}

export class ProviderStore {
  readonly file: string;
  readonly defaultsFile: string;
  private readonly env: Readonly<NodeJS.ProcessEnv>;
  private readonly translators: ProviderTranslator[] = [];
  private readonly extensionProviders = new Map<string, RegisteredExtensionProvider>();
  private readonly extensionClosers: Array<() => Promise<void> | void> = [];
  private readonly modelCache = new FencedProviderModelCache<DiscoveredModel>();

  constructor(stateDir: string, env: Readonly<NodeJS.ProcessEnv> = process.env) {
    const configured = env.PIER_PROVIDERS_CONFIG;
    if (configured && !isAbsolute(configured))
      throw new Error('PIER_PROVIDERS_CONFIG must be an absolute path');
    this.file = configured ?? join(stateDir, 'providers.json');
    this.defaultsFile = join(dirname(this.file), 'provider-defaults.json');
    this.env = env;
  }

  /** Register a protocol translator (reserved hook for cross-wire gateway adaptation). */
  registerTranslator(translator: ProviderTranslator) {
    this.translators.push(translator);
  }

  /** Register providers and/or translators contributed by an installed ProviderExtension. */
  registerExtension(extensionId: string, contribution: ProviderExtensionContribution) {
    if (contribution.close) this.extensionClosers.push(contribution.close);
    for (const translator of contribution.translators ?? []) {
      this.registerTranslator(translator);
    }
    for (const definition of contribution.providers ?? []) {
      const normalized = normalizeProvider({
        id: definition.id,
        label: definition.label,
        wireApi: definition.wireApi,
        baseUrl: definition.baseUrl,
        defaultModel: definition.defaultModel,
        models: definition.models,
        publicHeaders: definition.publicHeaders,
        agents: definition.agents,
      });
      if (this.extensionProviders.has(normalized.id)) {
        throw new Error('Duplicate extension provider ID: ' + normalized.id);
      }
      this.extensionProviders.set(normalized.id, { extensionId, normalized, definition });
    }
  }

  async close() {
    const closers = this.extensionClosers.splice(0);
    await Promise.allSettled(closers.map((close) => close()));
  }

  private readAll(): StoredProvider[] {
    if (!existsSync(this.file)) return [];
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.file, 'utf8'));
    } catch {
      return [];
    }
    if (!Array.isArray(raw)) return [];
    const entries: StoredProvider[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      try {
        entries.push(normalizeProvider(item as UpsertProviderInput));
      } catch {
        // Ignore malformed hand-edited records so valid gateways keep working.
      }
    }
    return entries;
  }

  private writeAll(entries: StoredProvider[]) {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = this.file + '.' + randomBytes(6).toString('hex') + '.tmp';
    writeFileSync(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(temp, 0o600);
    renameSync(temp, this.file);
  }

  private readRawDefaults(): ProviderDefaults {
    if (!existsSync(this.defaultsFile)) return {};
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(this.defaultsFile, 'utf8'));
    } catch {
      return {};
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: ProviderDefaults = {};
    for (const wireApi of providerWireApis) {
      const value = (raw as Record<string, unknown>)[wireApi];
      if (typeof value !== 'string') continue;
      const id = value.trim().toLowerCase();
      if (providerIdPattern.test(id) && id !== nativeProviderId) {
        out[wireApi] = id;
      }
    }
    return out;
  }

  private writeDefaults(defaults: ProviderDefaults) {
    mkdirSync(dirname(this.defaultsFile), { recursive: true, mode: 0o700 });
    const temp = this.defaultsFile + '.' + randomBytes(6).toString('hex') + '.tmp';
    writeFileSync(temp, JSON.stringify(defaults, null, 2) + '\n', { mode: 0o600 });
    if (process.platform !== 'win32') chmodSync(temp, 0o600);
    renameSync(temp, this.defaultsFile);
  }

  private activeProxyMap(): Map<string, StoredProvider> {
    const map = new Map<string, StoredProvider>();
    for (const entry of this.readAll()) {
      map.set(entry.id, entry);
    }
    for (const [id, ext] of this.extensionProviders) {
      map.set(id, ext.normalized);
    }
    return map;
  }

  private findProxyEntry(id: string): StoredProvider | undefined {
    const ext = this.extensionProviders.get(id);
    if (ext) return ext.normalized;
    return this.readAll().find((item) => item.id === id);
  }

  private pruneDefaultsForProvider(providerId: string, keepWireApi?: ProviderWireApi) {
    if (!existsSync(this.defaultsFile)) return;
    const raw = this.readRawDefaults();
    let changed = false;
    for (const wireApi of providerWireApis) {
      if (raw[wireApi] === providerId && wireApi !== keepWireApi) {
        delete raw[wireApi];
        changed = true;
      }
    }
    if (changed) {
      this.writeDefaults(raw);
    }
  }

  getDefaults(): ProviderDefaults {
    const raw = this.readRawDefaults();
    const active = this.activeProxyMap();
    const valid: ProviderDefaults = {};
    for (const wireApi of providerWireApis) {
      const id = raw[wireApi];
      if (!id) continue;
      const entry = active.get(id);
      if (entry && entry.wireApi === wireApi) {
        valid[wireApi] = id;
      }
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
    if (!entry) {
      throw new PierError('provider_not_found', `未找到模型通道「${id}」。`, 404);
    }
    return this.setDefaultForWireApi(entry.wireApi, entry.id);
  }

  setDefaultForWireApi(wireApi: ProviderWireApi, providerId: string | null): ProviderDefaults {
    if (!providerWireApis.includes(wireApi)) {
      throw new PierError('invalid_provider', '不支持的协议类型。', 400);
    }
    const next = this.getDefaults();
    if (
      providerId === null ||
      providerId.trim() === '' ||
      providerId.trim().toLowerCase() === nativeProviderId
    ) {
      delete next[wireApi];
      this.writeDefaults(next);
      return next;
    }
    const id = providerId.trim().toLowerCase();
    if (!providerIdPattern.test(id)) {
      throw new PierError('invalid_provider', '通道 ID 格式无效。', 400);
    }
    const entry = this.findProxyEntry(id);
    if (!entry) {
      throw new PierError('provider_not_found', `未找到模型通道「${id}」。`, 404);
    }
    if (entry.wireApi !== wireApi) {
      throw new PierError(
        'provider_wire_mismatch',
        `通道「${entry.label}」使用 ${entry.wireApi} 协议，无法设为 ${wireApi} 协议的默认网关。`,
        409,
      );
    }
    next[wireApi] = entry.id;
    this.writeDefaults(next);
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
      // A default gateway restricted by an agents whitelist must not hijack
      // another runtime sharing the same wireApi.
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
    } = {
      source: 'custom',
    },
    defaults: ProviderDefaults = {},
  ): ProviderProfile {
    return {
      id: entry.id,
      label: entry.label,
      mode: 'proxy',
      source: meta.source,
      ...(meta.extensionId && { extensionId: meta.extensionId }),
      wireApi: entry.wireApi,
      baseUrl: entry.baseUrl,
      ...(entry.defaultModel && { defaultModel: entry.defaultModel }),
      ...(entry.models?.length && { models: entry.models }),
      ...(entry.publicHeaders && { publicHeaders: entry.publicHeaders }),
      ...(entry.apiKeyEnv && { apiKeyEnv: entry.apiKeyEnv }),
      ...(entry.agents?.length && { agents: entry.agents }),
      hasCredentials: meta.hasCredentials ?? !!this.resolveSecret(entry),
      ...(meta.requiresCredentials && { requiresCredentials: true }),
      isDefault: defaults[entry.wireApi] === entry.id,
    };
  }

  private matchesFilter(
    entry: StoredProvider,
    filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] },
  ) {
    if (!providerAllowsAgent(entry, filter?.agent)) return false;
    if (!this.canServe(entry.wireApi, filter?.wireApis)) return false;
    return true;
  }

  canServeWireApi(wireApi: ProviderWireApi, expected: ProviderWireApi): boolean {
    return this.canServe(wireApi, [expected]);
  }

  private canServe(wireApi: ProviderWireApi, expected?: readonly ProviderWireApi[]): boolean {
    if (!expected?.length) return true;
    if (expected.includes(wireApi)) return true;
    return this.translators.some(
      (t) => expected.includes(t.fromWireApi) && t.toWireApi === wireApi,
    );
  }

  list(filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] }): ProviderProfile[] {
    const defaults = this.getDefaults();
    const extProfiles = [...this.extensionProviders.values()]
      .filter(({ normalized }) => this.matchesFilter(normalized, filter))
      .map(({ extensionId, normalized, definition }) =>
        this.toPublic(
          normalized,
          {
            source: 'extension',
            extensionId,
            hasCredentials: hasResolvedExtensionCredentials(definition),
            requiresCredentials: extensionRequiresCredentials(definition),
          },
          defaults,
        ),
      );
    const customProfiles = this.readAll()
      .filter(
        (entry) => !this.extensionProviders.has(entry.id) && this.matchesFilter(entry, filter),
      )
      .map((entry) => this.toPublic(entry, { source: 'custom' }, defaults));
    return [nativeProfile, ...extProfiles, ...customProfiles];
  }

  async listAsync(filter?: {
    agent?: Agent;
    wireApis?: readonly ProviderWireApi[];
  }): Promise<ProviderProfile[]> {
    const defaults = this.getDefaults();
    const extMatches = [...this.extensionProviders.values()].filter(({ normalized }) =>
      this.matchesFilter(normalized, filter),
    );
    const extProfiles = await Promise.all(
      extMatches.map(async ({ extensionId, normalized, definition }) =>
        this.toPublic(
          normalized,
          {
            source: 'extension',
            extensionId,
            hasCredentials: await hasResolvedExtensionCredentialsAsync(definition),
            requiresCredentials: extensionRequiresCredentials(definition),
          },
          defaults,
        ),
      ),
    );
    const customProfiles = this.readAll()
      .filter(
        (entry) => !this.extensionProviders.has(entry.id) && this.matchesFilter(entry, filter),
      )
      .map((entry) => this.toPublic(entry, { source: 'custom' }, defaults));
    return [nativeProfile, ...extProfiles, ...customProfiles];
  }

  get(id: string): ProviderProfile | undefined {
    if (id === nativeProviderId) return nativeProfile;
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(id);
    if (ext) {
      return this.toPublic(
        ext.normalized,
        {
          source: 'extension',
          extensionId: ext.extensionId,
          hasCredentials: hasResolvedExtensionCredentials(ext.definition),
          requiresCredentials: extensionRequiresCredentials(ext.definition),
        },
        defaults,
      );
    }
    const found = this.readAll().find((item) => item.id === id);
    return found ? this.toPublic(found, { source: 'custom' }, defaults) : undefined;
  }

  async getAsync(id: string): Promise<ProviderProfile | undefined> {
    if (id === nativeProviderId) return nativeProfile;
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(id);
    if (ext) {
      return this.toPublic(
        ext.normalized,
        {
          source: 'extension',
          extensionId: ext.extensionId,
          hasCredentials: await hasResolvedExtensionCredentialsAsync(ext.definition),
          requiresCredentials: extensionRequiresCredentials(ext.definition),
        },
        defaults,
      );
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
    this.writeAll(entries);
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
    this.writeAll(next);
    this.pruneDefaultsForProvider(id);
    this.modelCache.invalidate(id);
    return true;
  }

  private async resolveStoredOrExtension(providerId: string): Promise<{
    entry: StoredProvider;
    profile: ProviderProfile;
    apiKey?: string;
    extension?: RegisteredExtensionProvider;
  }> {
    const defaults = this.getDefaults();
    const ext = this.extensionProviders.get(providerId);
    if (ext) {
      const dynamic = await ext.definition.resolveCredentials?.();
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
        ...(mergedHeaders && { publicHeaders: mergedHeaders }),
      };
      return {
        entry,
        profile: this.toPublic(
          entry,
          {
            source: 'extension',
            extensionId: ext.extensionId,
            hasCredentials: Boolean(apiKey),
            requiresCredentials: extensionRequiresCredentials(ext.definition),
          },
          defaults,
        ),
        ...(apiKey && { apiKey }),
        extension: ext,
      };
    }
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
  ): Promise<ResolvedProvider> {
    if (!providerId || providerId === nativeProviderId) {
      return { profile: nativeProfile };
    }
    const { entry: found, profile, apiKey } = await this.resolveStoredOrExtension(providerId);
    const resolved: ResolvedProvider = { profile, ...(apiKey && { apiKey }) };
    Object.defineProperties(resolved, {
      toJSON: { value: () => ({ profile, hasCredentials: !!apiKey }) },
      [inspect.custom]: { value: () => ({ profile, apiKey: apiKey ? '[redacted]' : undefined }) },
    });

    if (expectedWireApis?.length && !expectedWireApis.includes(found.wireApi)) {
      const translator = this.translators.find(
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
      const translated: ResolvedProvider = {
        profile: {
          ...profile,
          wireApi: translator.fromWireApi,
          baseUrl: target.baseUrl,
          ...(target.publicHeaders && { publicHeaders: target.publicHeaders }),
        },
        apiKey: target.apiKey ?? apiKey,
        release: target.release,
      };
      Object.defineProperties(translated, {
        toJSON: {
          value: () => ({ profile: translated.profile, hasCredentials: !!translated.apiKey }),
        },
        [inspect.custom]: {
          value: () => ({
            profile: translated.profile,
            apiKey: translated.apiKey ? '[redacted]' : undefined,
          }),
        },
      });
      return translated;
    }
    return resolved;
  }

  private async probeTarget(target: {
    wireApi: ProviderWireApi;
    baseUrl: string;
    publicHeaders?: Readonly<Record<string, string>>;
    apiKey?: string;
  }): Promise<ProviderProbeResult & { discovered: DiscoveredModel[] }> {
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
      try {
        const response = await fetch(probeUrl, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(8_000),
        });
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
            continue;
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
      } catch (error) {
        lastError = error instanceof Error ? error.message : '无法连接到代理网关';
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

  private cacheFingerprint(entry: StoredProvider, apiKey?: string) {
    return JSON.stringify([
      entry.wireApi,
      entry.baseUrl,
      entry.publicHeaders ?? null,
      Boolean(apiKey),
    ]);
  }

  async probe(id: string): Promise<ProviderProbeResult> {
    if (id === nativeProviderId) return { ok: true, latencyMs: 0, models: [] };
    const { entry: found, apiKey, extension } = await this.resolveStoredOrExtension(id);
    if (extension?.definition.probe) {
      if (extension.definition.listModels) {
        return extension.definition.probe();
      }
      const generation = this.modelCache.begin(id);
      const result = await extension.definition.probe();
      if (result.ok) {
        this.modelCache.commit(
          id,
          generation,
          this.cacheFingerprint(found, apiKey),
          result.models.map((m) => ({ id: m, name: m })),
        );
      }
      return result;
    }
    const generation = this.modelCache.begin(id);
    const { discovered, ...result } = await this.probeTarget({
      wireApi: found.wireApi,
      baseUrl: found.baseUrl,
      publicHeaders: found.publicHeaders,
      apiKey,
    });
    if (result.ok) {
      this.modelCache.commit(id, generation, this.cacheFingerprint(found, apiKey), discovered);
    }
    return result;
  }

  async probeDraft(input: ProbeProviderDraftInput): Promise<ProviderProbeResult> {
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
      const fromEnv = this.env[apiKeyEnv];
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
      const existing = this.readAll().find((item) => item.id === input.existingId);
      apiKey = existing ? this.resolveSecret(existing) : undefined;
    }
    const { discovered: _discovered, ...result } = await this.probeTarget({
      wireApi: input.wireApi,
      baseUrl,
      publicHeaders,
      apiKey,
    });
    return result;
  }

  async replyModels(
    id: string,
    options: {
      refresh?: boolean;
      currentModel?: string;
      currentEffort?: string;
      catalog?: ModelCatalogRead;
    } = {},
  ): Promise<ReplyModels> {
    if (id === nativeProviderId)
      throw new PierError('reply_settings_unavailable', '原生模型列表请从对应运行时读取。', 409);
    const load = async () => {
      const { entry, apiKey, extension } = await this.resolveStoredOrExtension(id);
      return this.discoverReplyModels(entry, apiKey, extension, options);
    };
    if (!options.catalog) return load();
    const found = this.findProxyEntry(id);
    if (!found) throw new PierError('provider_not_found', '模型通道不存在。', 404);
    let data: ReplyModels;
    try {
      data = await options.catalog(
        providerCatalogScope(found, this.file, this.extensionProviders.get(id)?.extensionId),
        load,
      );
    } catch (error) {
      if (
        error instanceof PierError &&
        error.code === 'model_catalog_unavailable' &&
        (found.defaultModel || found.models?.length)
      ) {
        return assembleProviderModels(found, [], options.currentModel, options.currentEffort);
      }
      throw error;
    }
    const activeModel = options.currentModel ?? found.defaultModel;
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
  ): Promise<ReplySettings | undefined> {
    if (!providerId || providerId === nativeProviderId || !settings?.effort) return settings;
    if (!this.findProxyEntry(providerId)) return stripEffortSetting(settings);
    try {
      const catalog = await this.replyModels(providerId, { refresh: false });
      return sanitizeProxyReplySettings(catalog, settings, fallbackModel);
    } catch {
      return stripEffortSetting(settings);
    }
  }

  private async discoverReplyModels(
    found: StoredProvider,
    apiKey: string | undefined,
    extension: RegisteredExtensionProvider | undefined,
    options: {
      refresh?: boolean;
      currentModel?: string;
      currentEffort?: string;
      catalog?: ModelCatalogRead;
    },
  ): Promise<ReplyModels> {
    const id = found.id;
    const refresh = options.refresh || !!options.catalog;
    const fingerprint = this.cacheFingerprint(found, apiKey);
    const fresh = !refresh
      ? this.modelCache.getFresh(id, fingerprint, MODEL_CACHE_TTL_MS)
      : undefined;
    let upstream: readonly DiscoveredModel[];
    if (fresh) {
      upstream = fresh;
    } else if (extension?.definition.listModels) {
      const generation = this.modelCache.begin(id);
      const customList = await extension.definition.listModels({ refresh });
      const parsed = customList
        .filter((item) => typeof item.id === 'string' && item.id.trim().length > 0)
        .map((item) => {
          const modelId = item.id.trim();
          const efforts = normalizeReplyEfforts(item.efforts);
          const rawDefaultEffort = normalizeReplyEffortId(item.defaultEffort);
          const defaultEffort =
            rawDefaultEffort && efforts.some((entry) => entry.id === rawDefaultEffort)
              ? rawDefaultEffort
              : undefined;
          const effortKinds = normalizeEffortKinds(item.effortKinds, efforts);
          return {
            id: modelId,
            name: item.name?.trim() || modelId,
            ...(efforts.length > 0 && { efforts }),
            ...(defaultEffort && { defaultEffort }),
            ...(effortKinds && { effortKinds }),
            ...(item.acceptsImages !== undefined && { acceptsImages: item.acceptsImages }),
          };
        });
      upstream = this.modelCache.commit(id, generation, fingerprint, parsed).models;
    } else {
      const generation = this.modelCache.begin(id);
      const probed = await this.probeTarget({
        wireApi: found.wireApi,
        baseUrl: found.baseUrl,
        publicHeaders: found.publicHeaders,
        apiKey,
      });
      if (!probed.ok && options.catalog)
        throw new PierError('model_catalog_unavailable', '无法读取上游模型列表。', 502);
      upstream = probed.ok
        ? this.modelCache.commit(id, generation, fingerprint, probed.discovered).models
        : probed.discovered;
    }

    return assembleProviderModels(found, upstream, options.currentModel, options.currentEffort);
  }

  quotaReader() {
    return createProviderQuotaReader(
      () => this.list(),
      (id) => this.extensionProviders.get(id)?.definition,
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
