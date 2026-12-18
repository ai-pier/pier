import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
} from './quota.ts';
import type { Agent } from './index.ts';
import type { ReplyModels } from './replies.ts';
export const providerWireApis = ['anthropic-messages', 'openai-responses', 'openai-chat'] as const;
export type ProviderWireApi = (typeof providerWireApis)[number];
export const providerIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const nativeProviderId = 'native';

/** Mapping from protocol wireApi to default proxy provider ID (absent means native). */
export type ProviderDefaults = Partial<Record<ProviderWireApi, string>>;

/** Public model gateway profile metadata (never exposes secret API keys). */
export interface ProviderProfile {
  id: string;
  label: string;
  mode: 'native' | 'proxy';
  /** Where this gateway came from: built-in native, installed provider extension, or user custom config. */
  source?: 'native' | 'extension' | 'custom';
  extensionId?: string;
  wireApi?: ProviderWireApi;
  baseUrl?: string;
  defaultModel?: string;
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  agents?: readonly Agent[];
  hasCredentials: boolean;
  /** Whether this proxy gateway is currently the default provider for its wireApi. */
  isDefault?: boolean;
}

export interface UpsertProviderInput {
  id: string;
  label: string;
  wireApi: ProviderWireApi;
  baseUrl: string;
  defaultModel?: string;
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  apiKey?: string;
  agents?: readonly Agent[];
}

export interface ProviderProbeResult {
  ok: boolean;
  latencyMs: number;
  status?: number;
  models: string[];
  endpoint?: string;
  error?: string;
}

export interface ProbeProviderDraftInput {
  wireApi: ProviderWireApi;
  baseUrl: string;
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  apiKey?: string;
  /** Optional saved provider ID whose stored secret should be reused when apiKey is omitted. */
  existingId?: string;
}

/** Local-only launch material resolved strictly on the executing device. */
export interface ResolvedProvider {
  profile: ProviderProfile;
  apiKey?: string;
  /** Optional cleanup hook when a protocol translator allocated a local endpoint. */
  release?(): void | Promise<void>;
}

/** Reserved hook for cross-protocol translation (e.g. Anthropic <-> OpenAI loopback proxy). */
export interface ProviderTranslationTarget {
  baseUrl: string;
  apiKey?: string;
  publicHeaders?: Readonly<Record<string, string>>;
  release?(): void | Promise<void>;
}

export interface ProviderTranslator {
  readonly fromWireApi: ProviderWireApi;
  readonly toWireApi: ProviderWireApi;
  prepare(resolved: ResolvedProvider): Promise<ProviderTranslationTarget>;
}

/** Read-only per-definition quota owner; launch credentials are deliberately absent. */
export interface ProviderQuotaReader {
  readonly providerId: string;
  readonly label: string;
  readonly quotaCapabilities: QuotaCapabilities;
  quotaScope(sourceBindingId: string): Promise<LocalQuotaScope | undefined>;
  readQuota(options: QuotaReadOptions & { sourceBindingId: string }): Promise<LocalQuotaReadResult>;
}

/** Host-owned provider registry and per-session provider persistence. */
export interface SessionProviderResolver {
  list(filter?: { agent?: Agent; wireApis?: readonly ProviderWireApi[] }): ProviderProfile[];
  resolve(
    providerId: string | undefined,
    expectedWireApis?: readonly ProviderWireApi[],
  ): Promise<ResolvedProvider>;
  models?(
    providerId: string,
    options?: { refresh?: boolean; currentModel?: string },
  ): Promise<ReplyModels>;
  /** Await before returning a successful launch receipt; durable backends may be asynchronous. */
  remember(nativeId: string, providerId: string, scope?: LocalQuotaScope): void | Promise<void>;
  /** Scope proven at launch, not inferred from the currently logged-in profile account. */
  scope?(nativeId: string): LocalQuotaScope | undefined;
  assigned(nativeId: string): string | undefined;
}
