import type {
  CapabilityAvailability,
  CapabilityOverviewResponse,
  ChannelOverviewItem,
  ChannelOverviewKind,
  ChannelOverviewResponse,
  EnabledExtensionCapabilityInfo,
  ExtensionSummaryItem,
  ExtensionSummaryResponse,
  ExtensionSummaryStatus,
  ScheduleOverviewItem,
  ScheduleOverviewResponse,
  ScheduleOverviewStatus,
  UsageAgentSummary,
  UsageDaySummary,
  UsageOverviewContribution,
  UsageOverviewResponse,
} from './capabilities.ts';

export const scheduleOverviewStatuses = ['idle', 'running', 'failed'] as const;
export const channelOverviewKinds = ['im', 'webhook', 'email', 'other'] as const;
export const extensionSummaryStatuses = ['active', 'idle', 'warning'] as const;

export const CAPABILITY_LIMITS = {
  idMaxLength: 128,
  pluginIdMaxLength: 64,
  nameMaxLength: 80,
  titleMaxLength: 80,
  descriptionMaxLength: 160,
  scheduleExprMaxLength: 96,
  summaryMaxLength: 120,
  groupSummaryMaxLength: 160,
  detailMaxLength: 160,
  metricLabelMaxLength: 32,
  metricValueMaxLength: 48,
  labelMaxLength: 64,
  agentMaxLength: 64,
  timestampMaxLength: 64,
  sessionIdMaxLength: 512,
  maxItems: 200,
  maxCapabilitiesPerExtension: 32,
} as const;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SCHEDULE_STATUS_SET = new Set<string>(scheduleOverviewStatuses);
const CHANNEL_KIND_SET = new Set<string>(channelOverviewKinds);
const EXTENSION_SUMMARY_STATUS_SET = new Set<string>(extensionSummaryStatuses);

export function createCapabilityAvailability(
  providerCount: number,
  available?: boolean,
): CapabilityAvailability {
  const count = sanitizeNonNegativeInt(providerCount) ?? 0;
  const hasProvider = count > 0;
  return {
    available: hasProvider ? (available ?? true) : false,
    hasProvider,
    providerCount: count,
  };
}

export function sanitizeCapabilityText(raw: unknown, maxLength: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001F\u007F<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength).trimEnd() : cleaned;
}

export function sanitizeCapabilityIdentifier(
  raw: unknown,
  maxLength: number = CAPABILITY_LIMITS.idMaxLength,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return undefined;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return undefined;
  if (FORBIDDEN_KEYS.has(trimmed)) return undefined;
  return trimmed;
}

export function sanitizeCapabilityTimestamp(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > CAPABILITY_LIMITS.timestampMaxLength) return undefined;
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return undefined;
  return Number.isFinite(Date.parse(trimmed)) ? trimmed : undefined;
}

export function sanitizeNonNegativeInt(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return Math.trunc(raw);
}

export function sanitizeNonNegativeNumber(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) return undefined;
  return raw;
}

export function isScheduleOverviewStatus(raw: unknown): raw is ScheduleOverviewStatus {
  return typeof raw === 'string' && SCHEDULE_STATUS_SET.has(raw);
}

export function sanitizeScheduleOverviewStatus(raw: unknown): ScheduleOverviewStatus | undefined {
  return isScheduleOverviewStatus(raw) ? raw : undefined;
}

export function isChannelOverviewKind(raw: unknown): raw is ChannelOverviewKind {
  return typeof raw === 'string' && CHANNEL_KIND_SET.has(raw);
}

export function sanitizeChannelOverviewKind(raw: unknown): ChannelOverviewKind | undefined {
  return isChannelOverviewKind(raw) ? raw : undefined;
}

export function isExtensionSummaryStatus(raw: unknown): raw is ExtensionSummaryStatus {
  return typeof raw === 'string' && EXTENSION_SUMMARY_STATUS_SET.has(raw);
}

export function sanitizeExtensionSummaryStatus(raw: unknown): ExtensionSummaryStatus | undefined {
  return isExtensionSummaryStatus(raw) ? raw : undefined;
}

export function sanitizeScheduleOverviewItem(raw: unknown): ScheduleOverviewItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const id = sanitizeCapabilityIdentifier(src.id, CAPABILITY_LIMITS.idMaxLength);
  const name = sanitizeCapabilityText(src.name, CAPABILITY_LIMITS.nameMaxLength);
  const scheduleExpr = sanitizeCapabilityText(
    src.scheduleExpr,
    CAPABILITY_LIMITS.scheduleExprMaxLength,
  );
  const status = sanitizeScheduleOverviewStatus(src.status);
  if (!id || !name || !scheduleExpr || typeof src.enabled !== 'boolean' || !status) {
    return undefined;
  }
  const lastRunAt = sanitizeCapabilityTimestamp(src.lastRunAt);
  const nextRunAt = sanitizeCapabilityTimestamp(src.nextRunAt);
  const targetSessionId = sanitizeCapabilityIdentifier(
    src.targetSessionId,
    CAPABILITY_LIMITS.sessionIdMaxLength,
  );
  const lastSummary = sanitizeCapabilityText(src.lastSummary, CAPABILITY_LIMITS.summaryMaxLength);
  return {
    id,
    name,
    scheduleExpr,
    enabled: src.enabled,
    status,
    ...(lastRunAt !== undefined && { lastRunAt }),
    ...(nextRunAt !== undefined && { nextRunAt }),
    ...(targetSessionId !== undefined && { targetSessionId }),
    ...(lastSummary !== undefined && { lastSummary }),
  };
}

export function sanitizeChannelOverviewItem(raw: unknown): ChannelOverviewItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const id = sanitizeCapabilityIdentifier(src.id, CAPABILITY_LIMITS.idMaxLength);
  const label = sanitizeCapabilityText(src.label, CAPABILITY_LIMITS.labelMaxLength);
  const kind = sanitizeChannelOverviewKind(src.kind);
  if (!id || !label || !kind || typeof src.connected !== 'boolean') {
    return undefined;
  }
  const activeRulesCount = sanitizeNonNegativeInt(src.activeRulesCount);
  const recentInboundCount = sanitizeNonNegativeInt(src.recentInboundCount);
  const lastActivityAt = sanitizeCapabilityTimestamp(src.lastActivityAt);
  return {
    id,
    label,
    kind,
    connected: src.connected,
    ...(activeRulesCount !== undefined && { activeRulesCount }),
    ...(recentInboundCount !== undefined && { recentInboundCount }),
    ...(lastActivityAt !== undefined && { lastActivityAt }),
  };
}

export function sanitizeExtensionSummaryItem(
  raw: unknown,
  authoritativePluginId?: string,
): ExtensionSummaryItem | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const id = sanitizeCapabilityIdentifier(src.id, CAPABILITY_LIMITS.idMaxLength);
  const pluginId = sanitizeCapabilityIdentifier(
    authoritativePluginId ?? src.pluginId,
    CAPABILITY_LIMITS.pluginIdMaxLength,
  );
  const title = sanitizeCapabilityText(src.title, CAPABILITY_LIMITS.titleMaxLength);
  const status = sanitizeExtensionSummaryStatus(src.status);
  if (!id || !pluginId || !title || !status) return undefined;
  const metricLabel = sanitizeCapabilityText(
    src.metricLabel,
    CAPABILITY_LIMITS.metricLabelMaxLength,
  );
  const metricValue = sanitizeCapabilityText(
    src.metricValue,
    CAPABILITY_LIMITS.metricValueMaxLength,
  );
  const detail = sanitizeCapabilityText(src.detail, CAPABILITY_LIMITS.detailMaxLength);
  return {
    id,
    pluginId,
    title,
    status,
    ...(metricLabel !== undefined && { metricLabel }),
    ...(metricValue !== undefined && { metricValue }),
    ...(detail !== undefined && { detail }),
  };
}

export function sanitizeEnabledExtensionCapabilityInfo(
  raw: unknown,
): EnabledExtensionCapabilityInfo | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const id = sanitizeCapabilityIdentifier(src.id, CAPABILITY_LIMITS.pluginIdMaxLength);
  const name = sanitizeCapabilityText(src.name, CAPABILITY_LIMITS.nameMaxLength);
  if (!id || !name) return undefined;
  const description = sanitizeCapabilityText(
    src.description,
    CAPABILITY_LIMITS.descriptionMaxLength,
  );
  const seen = new Set<string>();
  const providedCapabilities: string[] = [];
  if (Array.isArray(src.providedCapabilities)) {
    for (const cap of src.providedCapabilities) {
      if (providedCapabilities.length >= CAPABILITY_LIMITS.maxCapabilitiesPerExtension) break;
      const clean = sanitizeCapabilityIdentifier(cap, 64);
      if (!clean || seen.has(clean)) continue;
      seen.add(clean);
      providedCapabilities.push(clean);
    }
  }
  return {
    id,
    name,
    ...(description !== undefined && { description }),
    providedCapabilities,
    ...(typeof src.hasWebView === 'boolean' && { hasWebView: src.hasWebView }),
  };
}

export function sanitizeUsageDaySummary(raw: unknown): UsageDaySummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const totalTokens = sanitizeNonNegativeInt(src.totalTokens);
  const inputTokens = sanitizeNonNegativeInt(src.inputTokens);
  const outputTokens = sanitizeNonNegativeInt(src.outputTokens);
  const activeSessions = sanitizeNonNegativeInt(src.activeSessions);
  const completedTurns = sanitizeNonNegativeInt(src.completedTurns);
  if (
    totalTokens === undefined ||
    inputTokens === undefined ||
    outputTokens === undefined ||
    activeSessions === undefined ||
    completedTurns === undefined
  ) {
    return undefined;
  }
  const estimatedCostUsd = sanitizeNonNegativeNumber(src.estimatedCostUsd);
  return {
    totalTokens,
    inputTokens,
    outputTokens,
    ...(estimatedCostUsd !== undefined && { estimatedCostUsd }),
    activeSessions,
    completedTurns,
  };
}

export function sanitizeUsageAgentSummary(raw: unknown): UsageAgentSummary | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const agent = sanitizeCapabilityText(src.agent, CAPABILITY_LIMITS.agentMaxLength);
  const totalTokens = sanitizeNonNegativeInt(src.totalTokens);
  const turns = sanitizeNonNegativeInt(src.turns);
  if (!agent || totalTokens === undefined || turns === undefined) return undefined;
  return { agent, totalTokens, turns };
}

export function sanitizeUsageOverviewContribution(
  raw: unknown,
): UsageOverviewContribution | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const src = raw as Record<string, unknown>;
  const today = sanitizeUsageDaySummary(src.today);
  const trailing7dTokens = sanitizeNonNegativeInt(src.trailing7dTokens);
  const byAgent = Array.isArray(src.byAgent)
    ? src.byAgent
        .slice(0, CAPABILITY_LIMITS.maxItems)
        .map((entry) => sanitizeUsageAgentSummary(entry))
        .filter((entry): entry is UsageAgentSummary => entry !== undefined)
    : undefined;
  return {
    ...(today !== undefined && { today }),
    ...(trailing7dTokens !== undefined && { trailing7dTokens }),
    ...(byAgent !== undefined && { byAgent }),
  };
}

export function mergeUsageOverviewContributions(
  contributions: readonly UsageOverviewContribution[],
): UsageOverviewContribution {
  let hasToday = false;
  let totalTokens = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let activeSessions = 0;
  let completedTurns = 0;
  let hasCost = false;
  let estimatedCostUsd = 0;
  let hasTrailing7d = false;
  let trailing7dTokens = 0;
  let hasByAgent = false;
  const byAgentMap = new Map<string, { totalTokens: number; turns: number }>();

  for (const item of contributions) {
    if (item.today) {
      hasToday = true;
      totalTokens += item.today.totalTokens;
      inputTokens += item.today.inputTokens;
      outputTokens += item.today.outputTokens;
      activeSessions += item.today.activeSessions;
      completedTurns += item.today.completedTurns;
      if (item.today.estimatedCostUsd !== undefined) {
        hasCost = true;
        estimatedCostUsd += item.today.estimatedCostUsd;
      }
    }
    if (item.trailing7dTokens !== undefined) {
      hasTrailing7d = true;
      trailing7dTokens += item.trailing7dTokens;
    }
    if (item.byAgent) {
      hasByAgent = true;
      for (const entry of item.byAgent) {
        const prev = byAgentMap.get(entry.agent);
        if (prev) {
          prev.totalTokens += entry.totalTokens;
          prev.turns += entry.turns;
        } else {
          byAgentMap.set(entry.agent, { totalTokens: entry.totalTokens, turns: entry.turns });
        }
      }
    }
  }

  const byAgent = hasByAgent
    ? [...byAgentMap.entries()]
        .map(([agent, stats]) => ({ agent, totalTokens: stats.totalTokens, turns: stats.turns }))
        .sort((a, b) => b.totalTokens - a.totalTokens || a.agent.localeCompare(b.agent))
    : undefined;

  return {
    ...(hasToday && {
      today: {
        totalTokens,
        inputTokens,
        outputTokens,
        ...(hasCost && { estimatedCostUsd: Number(estimatedCostUsd.toFixed(6)) }),
        activeSessions,
        completedTurns,
      },
    }),
    ...(hasTrailing7d && { trailing7dTokens }),
    ...(byAgent !== undefined && { byAgent }),
  };
}

function asRecord(raw: unknown): Record<string, unknown> | undefined {
  return raw && typeof raw === 'object' && !Array.isArray(raw)
    ? (raw as Record<string, unknown>)
    : undefined;
}

function normalizeAvailability(raw: Record<string, unknown> | undefined): CapabilityAvailability {
  const rawCount = sanitizeNonNegativeInt(raw?.providerCount);
  const hasProvider = typeof raw?.hasProvider === 'boolean' ? raw.hasProvider : (rawCount ?? 0) > 0;
  const providerCount = rawCount ?? (hasProvider ? 1 : 0);
  const available =
    typeof raw?.available === 'boolean' ? (hasProvider ? raw.available : false) : hasProvider;
  return { available, hasProvider, providerCount };
}

export function sanitizeScheduleOverviewResponse(raw: unknown): ScheduleOverviewResponse {
  const src = asRecord(raw);
  const availability = normalizeAvailability(src);
  const items = Array.isArray(src?.items)
    ? src.items
        .slice(0, CAPABILITY_LIMITS.maxItems)
        .map((item) => sanitizeScheduleOverviewItem(item))
        .filter((item): item is ScheduleOverviewItem => item !== undefined)
    : [];
  return { ...availability, items };
}

export function sanitizeChannelOverviewResponse(raw: unknown): ChannelOverviewResponse {
  const src = asRecord(raw);
  const availability = normalizeAvailability(src);
  const items = Array.isArray(src?.items)
    ? src.items
        .slice(0, CAPABILITY_LIMITS.maxItems)
        .map((item) => sanitizeChannelOverviewItem(item))
        .filter((item): item is ChannelOverviewItem => item !== undefined)
    : [];
  return { ...availability, items };
}

export function sanitizeUsageOverviewResponse(raw: unknown): UsageOverviewResponse {
  const src = asRecord(raw);
  const availability = normalizeAvailability(src);
  const contribution = sanitizeUsageOverviewContribution(src);
  return {
    ...availability,
    ...(contribution?.today !== undefined && { today: contribution.today }),
    ...(contribution?.trailing7dTokens !== undefined && {
      trailing7dTokens: contribution.trailing7dTokens,
    }),
    ...(contribution?.byAgent !== undefined && { byAgent: contribution.byAgent }),
  };
}

export function sanitizeExtensionSummaryResponse(raw: unknown): ExtensionSummaryResponse {
  const src = asRecord(raw);
  const availability = normalizeAvailability(src);
  const items = Array.isArray(src?.items)
    ? src.items
        .slice(0, CAPABILITY_LIMITS.maxItems)
        .map((item) => sanitizeExtensionSummaryItem(item))
        .filter((item): item is ExtensionSummaryItem => item !== undefined)
    : [];
  return { ...availability, items };
}

export function sanitizeCapabilityOverviewResponse(raw: unknown): CapabilityOverviewResponse {
  const src = asRecord(raw);
  const caps = asRecord(src?.capabilities);
  const quota = caps?.quota !== undefined ? normalizeAvailability(asRecord(caps.quota)) : undefined;
  const extensions = Array.isArray(src?.extensions)
    ? src.extensions
        .slice(0, CAPABILITY_LIMITS.maxItems)
        .map((entry) => sanitizeEnabledExtensionCapabilityInfo(entry))
        .filter((entry): entry is EnabledExtensionCapabilityInfo => entry !== undefined)
    : [];
  return {
    capabilities: {
      topology: normalizeAvailability(asRecord(caps?.topology)),
      schedules: normalizeAvailability(asRecord(caps?.schedules)),
      channels: normalizeAvailability(asRecord(caps?.channels)),
      usage: normalizeAvailability(asRecord(caps?.usage)),
      summaries: normalizeAvailability(asRecord(caps?.summaries)),
      ...(quota !== undefined && { quota }),
    },
    extensions,
  };
}
