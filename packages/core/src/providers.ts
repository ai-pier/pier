import { PierError } from './error.ts';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaReadOptions,
} from './quota.ts';
import type { Agent } from './index.ts';
import type { ReplyModels } from './replies.ts';
export type {
  ProviderExtensionQuickConfigMeta,
  ProviderExtensionRecommendationGroup,
  ProviderQuotaSummary,
  ProviderRecommendedRecipe,
  ProviderRecommendedRecipeSlot,
} from './plugin-provider.ts';
export const providerWireApis = ['anthropic-messages', 'openai-responses', 'openai-chat'] as const;
export type ProviderWireApi = (typeof providerWireApis)[number];
export const providerRemoteCompactionModes = ['v2'] as const;
export type ProviderRemoteCompactionMode = (typeof providerRemoteCompactionModes)[number];
export const trustDomains = ['internal', 'external', 'custom'] as const;
export type TrustDomain = (typeof trustDomains)[number];
const trustDomainSet: ReadonlySet<string> = new Set(trustDomains);

/**
 * Strictly validate an optional trust domain declaration (`internal` | `external` | `custom`).
 * Returns `undefined` when omitted so legacy extensions keep existing behavior unchanged.
 */
export function normalizeTrustDomain(input: unknown): TrustDomain | undefined {
  if (input === undefined) return undefined;
  if (typeof input !== 'string' || !trustDomainSet.has(input)) {
    throw new PierError(
      'invalid_provider',
      `不支持的安全域声明（trustDomain 仅支持 ${trustDomains.join(', ')}）。`,
      400,
    );
  }
  return input as TrustDomain;
}

/** Optional protocol capabilities declared by a proxy provider gateway. */
export interface ProviderCapabilities {
  readonly remoteCompaction?: ProviderRemoteCompactionMode;
}

const providerRemoteCompactionModeSet: ReadonlySet<string> = new Set(providerRemoteCompactionModes);
const knownProviderCapabilityKeys: ReadonlySet<string> = new Set(['remoteCompaction']);

/**
 * Strictly validate and normalize provider protocol capabilities (fail-closed).
 * Returns `undefined` when absent or empty so undeclared providers incur zero extra fields.
 */
export function normalizeProviderCapabilities(input: unknown): ProviderCapabilities | undefined {
  if (input === undefined) return undefined;
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new PierError('invalid_provider', '通道能力配置（capabilities）必须是对象。', 400);
  }
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    throw new PierError('invalid_provider', '通道能力配置（capabilities）必须是普通对象。', 400);
  }
  const record = input as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!knownProviderCapabilityKeys.has(key)) {
      throw new PierError('invalid_provider', `不支持的通道能力字段：${key}。`, 400);
    }
  }
  let remoteCompaction: ProviderRemoteCompactionMode | undefined;
  if (Object.hasOwn(record, 'remoteCompaction') && record.remoteCompaction !== undefined) {
    if (
      typeof record.remoteCompaction !== 'string' ||
      !providerRemoteCompactionModeSet.has(record.remoteCompaction)
    ) {
      throw new PierError(
        'invalid_provider',
        `不支持的 remoteCompaction 能力模式（仅支持 ${providerRemoteCompactionModes.join(', ')}）。`,
        400,
      );
    }
    remoteCompaction = record.remoteCompaction as ProviderRemoteCompactionMode;
  }
  if (remoteCompaction === undefined) return undefined;
  return Object.freeze({ remoteCompaction });
}
export const providerIdPattern = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const nativeProviderId = 'native';

/** Mapping from protocol wireApi to default proxy provider ID (absent means native). */
export type ProviderDefaults = Partial<Record<ProviderWireApi, string>>;

/**
 * Agent whitelist gate shared by daemon resolution and every UI filter.
 * A proxy declaring a non-empty `agents` whitelist only serves the listed agents;
 * a provider without a whitelist (including native) serves every agent.
 */
export function providerAllowsAgent(
  provider: Pick<ProviderProfile, 'agents'> | undefined,
  agent: Agent | undefined,
): boolean {
  if (!agent) return true;
  const allowed = provider?.agents;
  if (!allowed || allowed.length === 0) return true;
  return allowed.includes(agent);
}

/** A runtime's catalog IDs, aliases or slash-delimited suffixes. Each must match one model. */
export interface ProviderModelTiers {
  readonly flagship?: string;
  readonly balanced?: string;
  readonly fast?: string;
  readonly referenceUrl?: string;
  readonly referenceDate?: string;
}

/** Public model gateway profile metadata (never exposes secret API keys). */
export interface ProviderProfile {
  id: string;
  label: string;
  mode: 'native' | 'proxy';
  /** Where this gateway came from: built-in native, installed provider extension, or user custom config. */
  source?: 'native' | 'extension' | 'custom';
  extensionId?: string;
  readonly modelTiers?: Readonly<Record<Agent, ProviderModelTiers>>;
  wireApi?: ProviderWireApi;
  baseUrl?: string;
  defaultModel?: string;
  models?: readonly string[];
  publicHeaders?: Readonly<Record<string, string>>;
  apiKeyEnv?: string;
  agents?: readonly Agent[];
  readonly capabilities?: ProviderCapabilities;
  /** Optional read-only trust domain boundary declared by this gateway or extension. */
  readonly trustDomain?: TrustDomain;
  hasCredentials: boolean;
  /** Whether this extension gateway requires dynamic credentials (`resolveCredentials` declared). */
  requiresCredentials?: boolean;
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
  readonly capabilities?: ProviderCapabilities;
  readonly trustDomain?: TrustDomain;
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
  readonly capabilities?: ProviderCapabilities;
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
    options?: { refresh?: boolean; currentModel?: string; currentEffort?: string },
  ): Promise<ReplyModels>;
  /** Await before returning a successful launch receipt; durable backends may be asynchronous. */
  remember(nativeId: string, providerId: string, scope?: LocalQuotaScope): void | Promise<void>;
  /** Scope proven at launch, not inferred from the currently logged-in profile account. */
  scope?(nativeId: string): LocalQuotaScope | undefined;
  assigned(nativeId: string): string | undefined;
}
