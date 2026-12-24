import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
} from './quota.ts';
import type {
  Agent,
  ProviderProbeResult,
  ProviderTranslator,
  ProviderWireApi,
  ReplyEffort,
  ReplyModel,
  SessionMcpProvider,
  SessionProviderResolver,
} from './index.ts';
import type { Binding } from './service.ts';

export const runtimeProtocolVersion = 1;
export const providerExtensionVersion = 1;
export const cliExtensionVersion = 1;

export interface RuntimeContext {
  env: Readonly<NodeJS.ProcessEnv>;
  /** Optional per-runtime-instance state directory (additive in v1). */
  readonly stateDir?: string;
  options: Readonly<Record<string, unknown>>;
  sessionMcp(source: string): SessionMcpProvider;
  /** Persistent opaque profile identity. It does not itself verify an authenticated account. */
  quotaScope?(source: string, accountIdentity?: string): LocalQuotaScope;
  /** Read an existing non-detached scope without changing it. A supplied account must match. */
  peekQuotaScope?(source: string, accountIdentity?: string): LocalQuotaScope | undefined;
  /** Optional host provider registry & per-session provider binding store (additive in v1). */
  providers?(source: string): SessionProviderResolver;
}

/** An explicitly installed local runtime module exports this contract as its default export. */
export interface RuntimeExtension {
  protocolVersion: typeof runtimeProtocolVersion;
  /** Defaults to running in the daemon process. */
  readonly hosting?: 'broker' | 'in-process';
  id: Agent;
  label: string;
  /** Optional pure identity resolver for multi-instance runtime packages (e.g. generic ACP presets). */
  identify?(options: Readonly<Record<string, unknown>>): { id: Agent; label?: string };
  create(context: RuntimeContext): Omit<Binding, 'label'> | Promise<Omit<Binding, 'label'>>;
}

export interface ProviderExtensionContext {
  env: Readonly<NodeJS.ProcessEnv>;
  stateDir: string;
  options: Readonly<Record<string, unknown>>;
}

export interface ProviderCatalogModel {
  id: string;
  name?: string;
  efforts?: readonly ReplyEffort[];
  defaultEffort?: string;
  effortKinds?: ReplyModel['effortKinds'];
  acceptsImages?: boolean;
}

export interface ExtensionProviderDefinition {
  readonly quotaCapabilities?: QuotaCapabilities;
  quotaScope?(sourceBindingId: string): Promise<LocalQuotaScope | undefined>;
  readQuota?(
    options: QuotaReadOptions & { sourceBindingId: string },
  ): Promise<LocalQuotaReadResult>;
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  /** Optional fallback model list when upstream does not expose /models. */
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  agents?: readonly Agent[];
  /** Optional launch-time dynamic credential / routing-header resolver (e.g. SSO, vault, env). */
  resolveCredentials?():
    | Promise<{ apiKey?: string; publicHeaders?: Readonly<Record<string, string>> } | undefined>
    | { apiKey?: string; publicHeaders?: Readonly<Record<string, string>> }
    | undefined;
  /** Optional custom upstream model catalog discovery (defaults to standard GET /models). */
  listModels?(options?: { refresh?: boolean }): Promise<readonly ProviderCatalogModel[]>;
  /** Optional custom connectivity/auth probe. */
  probe?(): Promise<ProviderProbeResult>;
}

export interface ProviderExtensionContribution {
  providers?: readonly ExtensionProviderDefinition[];
  translators?: readonly ProviderTranslator[];
  close?(): Promise<void> | void;
}

/** An explicitly installed gateway/provider extension module exports this contract as default. */
export interface ProviderExtension {
  protocolVersion: typeof providerExtensionVersion;
  id: string;
  label?: string;
  create(
    context: ProviderExtensionContext,
  ): ProviderExtensionContribution | Promise<ProviderExtensionContribution>;
}

/** Context passed to pluggable CLI extensions loaded from cli-extensions.json. */
export interface CliExtensionContext {
  /** Commander root Command instance where subcommands can be registered. */
  program: unknown;
  /** Opens an authenticated PierClient targeting the local daemon. */
  client(): unknown;
  /** Resolved local daemon configuration (port, state dir, baseUrl, project roots). */
  config: Readonly<{
    port: number;
    state: string;
    baseUrl: string;
    roots?: readonly string[];
  }>;
  /** Prints structured JSON to stdout for consistent CLI & agent consumption. */
  output(value: unknown): void;
  /**
   * Resolves and ensures (with 0700 permissions) the isolated per-plugin data directory
   * `<stateDir>/plugin-data/<pluginId>` after strictly validating `pluginId`.
   */
  pluginDataDir(pluginId: string): string;
  env: Readonly<NodeJS.ProcessEnv>;
  options: Readonly<Record<string, unknown>>;
}

/** An explicitly installed CLI extension module exports this contract as its default export. */
export interface CliExtension {
  protocolVersion: typeof cliExtensionVersion;
  id: string;
  description?: string;
  register(context: CliExtensionContext): void | Promise<void>;
}

export * from './plugin.ts';
export function runtimeStringOptions<K extends string>(
  options: RuntimeContext['options'],
  keys: readonly K[],
) {
  const allowed = new Set<string>(keys);
  for (const [key, value] of Object.entries(options)) {
    if (!allowed.has(key) || typeof value !== 'string' || !value.trim())
      throw new Error('Invalid runtime option: ' + key);
  }
  return options as Readonly<Partial<Record<K, string>>>;
}
