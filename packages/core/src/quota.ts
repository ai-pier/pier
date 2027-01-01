import type {
  Agent,
  ProviderDefaults,
  ProviderExtensionRecommendationGroup,
  ProviderProfile,
  RuntimeSource,
  TrustDomain,
} from './index.ts';

/** Account quota is independent of transcript token usage and context capacity. */
export type QuotaModelMatch =
  | { kind: 'all' }
  | { kind: 'models'; modelIds: readonly string[] }
  | { kind: 'group'; groupId: string; modelIds?: readonly string[] }
  | { kind: 'unknown' };
export type QuotaUnit = 'credits' | 'requests' | 'tokens' | 'currency' | 'other';
export type QuotaMetric =
  | { kind: 'percent'; usedPercent: number; remainingPercent: number }
  | {
      kind: 'amount';
      remaining?: string;
      used?: string;
      limit?: string;
      unit: QuotaUnit;
      currency?: string;
      unitLabel?: string;
    }
  | { kind: 'unlimited'; used?: string; unit: QuotaUnit; currency?: string; unitLabel?: string }
  | { kind: 'unknown' };
export interface QuotaWindow {
  id: string;
  label: string;
  modelMatch: QuotaModelMatch;
  metric: QuotaMetric;
  /** Only supplied when the upstream declares the window duration. */
  windowSeconds?: number;
  resetsAt?: string;
  observedAt: string;
  source: 'active' | 'event' | 'history';
  state?: 'allowed' | 'warning' | 'exhausted' | 'disabled' | 'unknown';
  upstreamActive?: boolean;
}
export type QuotaOwner =
  | { kind: 'runtime'; agent: Agent }
  | { kind: 'provider'; providerId: string };
export interface QuotaTarget {
  deviceId: string;
  sourceBindingId: string;
  owner: QuotaOwner;
  /** Persistent, locally minted opaque identity; never a credential or token hash. */
  quotaScopeId: string;
  accountGeneration: string;
}
export type LocalQuotaScope = Pick<QuotaTarget, 'quotaScopeId' | 'accountGeneration'>;
export interface RuntimeQuotaSnapshot {
  version: 1;
  target: QuotaTarget;
  label: string;
  observedAt: string;
  completeness: 'complete' | 'partial';
  windows: readonly QuotaWindow[];
  plan?: { id?: string; label?: string };
  extraUsage?: { enabled?: boolean; metric?: QuotaMetric; resetsAt?: string };
}
export type QuotaUnavailableReason =
  | 'unsupported'
  | 'not-observed'
  | 'auth-required'
  | 'not-subscription'
  | 'scope-unverified'
  | 'schema-unverified'
  | 'source-unavailable';
export type QuotaReadResult =
  | { kind: 'available'; snapshot: RuntimeQuotaSnapshot }
  | { kind: 'unavailable'; reason: QuotaUnavailableReason }
  | {
      kind: 'failed';
      code: 'rate-limited' | 'timeout' | 'protocol-error' | 'upstream-error';
      retryAt?: string;
    };
export interface QuotaCapabilities {
  passive: boolean;
  active: 'supported' | 'unsupported' | 'experimental';
}
export interface QuotaReadOptions {
  mode: 'cached' | 'refresh';
  /** Host-authorized generation fence; clients cannot select or override an account scope. */
  expectedScope?: LocalQuotaScope;
  /** Local process cancellation only; never serialized into RPC. */
  signal?: AbortSignal;
}
export type LocalQuotaSnapshot = Omit<RuntimeQuotaSnapshot, 'target'> & {
  scope: LocalQuotaScope;
};
export type LocalQuotaReadResult =
  | { kind: 'available'; snapshot: LocalQuotaSnapshot }
  | Exclude<QuotaReadResult, { kind: 'available' }>;
export interface QuotaView {
  target: QuotaTarget;
  /** Source-owned capability fact; experimental active reads are not enabled by Phase 1 UI. */
  capabilities?: QuotaCapabilities;
  /** A failed observation remains failed even when a previous snapshot exists. */
  current: QuotaReadResult;
  lastSnapshot?: RuntimeQuotaSnapshot;
  freshness: 'fresh' | 'stale';
  connectivity: 'online' | 'offline';
  fetchedAt?: string;
  nextRefreshAt?: string;
}

/** Observed channel-level quota exhaustion cooldown persisted by the daemon. */
export interface ChannelQuotaExhaustion {
  agent: Agent;
  providerId: string;
  modelGroup?: string;
  observedAt: string;
  expiresAt: string;
  resetsAt?: string;
  code?: string;
  detail?: string;
}

/** Lightweight passive event payload emitted on channel exhaustion and recovery. */
export interface QuotaChannelEventPayload {
  agent: Agent;
  provider: string;
  modelGroup?: string;
  reason: string;
  resetsAt?: string;
  observedAt: string;
}

export interface CreateCatalogChannel {
  agent: Agent;
  agentLabel: string;
  providerId: string;
  providerLabel: string;
  mode: 'native' | 'proxy';
  readonly trustDomain?: TrustDomain;
  canCreate: boolean;
  canFork?: boolean;
  defaultModel?: string;
  isDefaultGateway?: boolean;
  exhaustion?: ChannelQuotaExhaustion;
}

export interface CreateCatalogSnapshot {
  deviceId: string;
  runtimes: RuntimeSource[];
  providers: ProviderProfile[];
  defaults: ProviderDefaults;
  exhaustions: ChannelQuotaExhaustion[];
  channels: CreateCatalogChannel[];
  providerExtensions?: readonly ProviderExtensionRecommendationGroup[];
}

/** Unified read-only quota overview entry across local and federated devices. */
export interface QuotaOverviewItem {
  deviceId: string;
  status: 'ready' | 'offline' | 'unsupported' | 'hidden' | 'failed';
  views: readonly QuotaView[];
}

export type QuotaOverviewEmptyReason = 'no_provider' | 'no_supported_channel' | 'empty';

export interface QuotaOverviewResponse {
  items: readonly QuotaOverviewItem[];
  /** True when quota overview capability is active and at least one supported channel can report quota. */
  available?: boolean;
  /** True when a quota overview provider or local quota capability is active. */
  hasProvider?: boolean;
  /** Number of channels capable of reporting quota snapshots in this response scope. */
  supportedChannelCount?: number;
  /** Structured explanation when `items` contains no displayable quota snapshots. */
  emptyReason?: QuotaOverviewEmptyReason;
}
