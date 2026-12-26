import type { PluginPrincipal } from './plugin-access.ts';
import type { SessionTopologyOverview } from './topology.ts';
import type {
  channelOverviewKinds,
  extensionSummaryStatuses,
  scheduleOverviewStatuses,
} from './capabilities-sanitize.ts';

export interface CapabilityAvailability {
  readonly available: boolean;
  readonly hasProvider: boolean;
  readonly providerCount: number;
}

export interface CapabilityAvailabilitySnapshot {
  readonly topology: CapabilityAvailability;
  readonly schedules: CapabilityAvailability;
  readonly channels: CapabilityAvailability;
  readonly usage: CapabilityAvailability;
  readonly summaries: CapabilityAvailability;
  readonly quota?: CapabilityAvailability;
}

export interface EnabledExtensionCapabilityInfo {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly providedCapabilities: readonly string[];
  readonly hasWebView?: boolean;
}

export interface CapabilityOverviewResponse {
  readonly capabilities: CapabilityAvailabilitySnapshot;
  readonly extensions: readonly EnabledExtensionCapabilityInfo[];
}

export type ScheduleOverviewStatus = (typeof scheduleOverviewStatuses)[number];

export interface ScheduleOverviewItem {
  readonly id: string;
  readonly name: string;
  readonly scheduleExpr: string;
  readonly enabled: boolean;
  readonly status: ScheduleOverviewStatus;
  readonly lastRunAt?: string;
  readonly nextRunAt?: string;
  readonly targetSessionId?: string;
  readonly lastSummary?: string;
}

export type ScheduleOverviewResponse = CapabilityAvailability & {
  readonly items: readonly ScheduleOverviewItem[];
};

export type ChannelOverviewKind = (typeof channelOverviewKinds)[number];

export interface ChannelOverviewItem {
  readonly id: string;
  readonly label: string;
  readonly kind: ChannelOverviewKind;
  readonly connected: boolean;
  readonly activeRulesCount?: number;
  readonly recentInboundCount?: number;
  readonly lastActivityAt?: string;
}

export type ChannelOverviewResponse = CapabilityAvailability & {
  readonly items: readonly ChannelOverviewItem[];
};

export interface UsageDaySummary {
  readonly totalTokens: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly estimatedCostUsd?: number;
  readonly activeSessions: number;
  readonly completedTurns: number;
}

export interface UsageAgentSummary {
  readonly agent: string;
  readonly totalTokens: number;
  readonly turns: number;
}

export interface UsageOverviewContribution {
  readonly today?: UsageDaySummary;
  readonly trailing7dTokens?: number;
  readonly byAgent?: readonly UsageAgentSummary[];
}

export type UsageOverviewResponse = CapabilityAvailability & UsageOverviewContribution;

export type ExtensionSummaryStatus = (typeof extensionSummaryStatuses)[number];

export interface ExtensionSummaryItem {
  readonly id: string;
  readonly pluginId: string;
  readonly title: string;
  readonly status: ExtensionSummaryStatus;
  readonly metricLabel?: string;
  readonly metricValue?: string;
  readonly detail?: string;
}

/** Input contributed by a plugin; the host authoritatively stamps `pluginId`. */
export type ExtensionSummaryContribution = Omit<ExtensionSummaryItem, 'pluginId'> & {
  readonly pluginId?: string;
};

export type ExtensionSummaryResponse = CapabilityAvailability & {
  readonly items: readonly ExtensionSummaryItem[];
};

export interface PluginCapabilityReadContext {
  readonly principal?: PluginPrincipal;
  readonly request?: unknown;
}

export interface PluginCapabilityReadOptions {
  readonly principal?: PluginPrincipal;
  readonly request?: unknown;
}

export type PluginScheduleOverviewProvider = (
  ctx: PluginCapabilityReadContext,
) =>
  | Promise<readonly ScheduleOverviewItem[] | undefined>
  | readonly ScheduleOverviewItem[]
  | undefined;

export type PluginChannelOverviewProvider = (
  ctx: PluginCapabilityReadContext,
) =>
  | Promise<readonly ChannelOverviewItem[] | undefined>
  | readonly ChannelOverviewItem[]
  | undefined;

export type PluginUsageOverviewProvider = (
  ctx: PluginCapabilityReadContext,
) => Promise<UsageOverviewContribution | undefined> | UsageOverviewContribution | undefined;

export type PluginExtensionSummaryProvider = (
  ctx: PluginCapabilityReadContext,
) =>
  | Promise<readonly ExtensionSummaryContribution[] | undefined>
  | readonly ExtensionSummaryContribution[]
  | undefined;

/** Read-only capability projection hooks exposed on `PierPluginServerHost`. */
export interface PierPluginCapabilityHost {
  /** Read merged read-only session topology together with capability availability metadata. */
  readSessionTopologyOverview?(
    options?: PluginCapabilityReadOptions,
  ): Promise<SessionTopologyOverview>;
  /** Synchronously inspect which read-only capability projections currently have active providers. */
  readCapabilityAvailability?(principal?: PluginPrincipal): CapabilityAvailabilitySnapshot;
  /** Read unified capability availability and sanitized metadata of enabled extensions. */
  readCapabilityOverview?(
    options?: PluginCapabilityReadOptions,
  ): Promise<CapabilityOverviewResponse>;
  /** Register a generic read-only schedule overview contributor. */
  registerScheduleOverviewProvider?(provider: PluginScheduleOverviewProvider): void;
  /** Read merged read-only schedule overview entries scoped to the caller principal. */
  readScheduleOverview?(options?: PluginCapabilityReadOptions): Promise<ScheduleOverviewResponse>;
  /** Register a generic read-only external channel overview contributor. */
  registerChannelOverviewProvider?(provider: PluginChannelOverviewProvider): void;
  /** Read merged read-only external channel overview entries scoped to the caller principal. */
  readChannelOverview?(options?: PluginCapabilityReadOptions): Promise<ChannelOverviewResponse>;
  /** Register a generic read-only usage overview contributor. */
  registerUsageOverviewProvider?(provider: PluginUsageOverviewProvider): void;
  /** Read merged read-only usage overview statistics scoped to the caller principal. */
  readUsageOverview?(options?: PluginCapabilityReadOptions): Promise<UsageOverviewResponse>;
  /** Register an open-ended generic read-only summary card contributor. */
  registerExtensionSummaryProvider?(provider: PluginExtensionSummaryProvider): void;
  /** Read merged sanitized summary cards across all registered contributors. */
  readExtensionSummaries?(options?: PluginCapabilityReadOptions): Promise<ExtensionSummaryResponse>;
}

export {
  CAPABILITY_LIMITS,
  channelOverviewKinds,
  createCapabilityAvailability,
  extensionSummaryStatuses,
  isChannelOverviewKind,
  isExtensionSummaryStatus,
  isScheduleOverviewStatus,
  mergeUsageOverviewContributions,
  sanitizeCapabilityIdentifier,
  sanitizeCapabilityOverviewResponse,
  sanitizeCapabilityText,
  sanitizeCapabilityTimestamp,
  sanitizeChannelOverviewItem,
  sanitizeChannelOverviewKind,
  sanitizeChannelOverviewResponse,
  sanitizeEnabledExtensionCapabilityInfo,
  sanitizeExtensionSummaryItem,
  sanitizeExtensionSummaryResponse,
  sanitizeExtensionSummaryStatus,
  sanitizeNonNegativeInt,
  sanitizeNonNegativeNumber,
  sanitizeScheduleOverviewItem,
  sanitizeScheduleOverviewResponse,
  sanitizeScheduleOverviewStatus,
  sanitizeUsageAgentSummary,
  sanitizeUsageDaySummary,
  sanitizeUsageOverviewContribution,
  sanitizeUsageOverviewResponse,
  scheduleOverviewStatuses,
} from './capabilities-sanitize.ts';
