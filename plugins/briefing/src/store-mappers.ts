import { z } from 'zod';
import {
  briefingLimits,
  parseCoordinatorScopeJsonStrict,
  priorityToBucket,
  type BriefingAuditRecord,
  type BriefingBucket,
  type BriefingBufferEntry,
  type BriefingCoordinator,
  type BriefingDigestState,
  type BriefingDigestStatus,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingOwnerPrefs,
  type BriefingPriority,
  type BriefingQueueItemStatus,
  type BriefingSource,
  type BriefingTriageQueueEntry,
  type BriefingTriageStatus,
  type BriefingWatermark,
  type InboxFilterRule,
  type InboxRuleAction,
  type InboxRuleSourceMode,
  inboxSourceRoles,
} from './model.ts';
import type {
  BriefingAuditRow,
  BriefingBufferRow,
  BriefingCoordinatorRow,
  BriefingDigestRow,
  BriefingInboxRuleRow,
  BriefingItemRow,
  BriefingMemoryRow,
  BriefingOwnerPrefsRow,
  BriefingTriageQueueRow,
  BriefingWatermarkRow,
} from './store-schema.ts';

function asBool(val: number | boolean | null | undefined): boolean {
  return val === true || val === 1;
}

export function rowToOwnerPrefs(row: BriefingOwnerPrefsRow): BriefingOwnerPrefs {
  return {
    ownerId: row.owner_id,
    overviewEnabled: asBool(row.overview_enabled),
    ...(row.hint_dismissed_at ? { hintDismissedAt: row.hint_dismissed_at } : {}),
    ...(row.default_coordinator_id ? { defaultCoordinatorId: row.default_coordinator_id } : {}),
    updatedAt: row.updated_at,
  };
}

export function rowToCoordinator(row: BriefingCoordinatorRow): BriefingCoordinator {
  const parsedScope = parseCoordinatorScopeJsonStrict(row.scope_json);
  const scopeCorrupted = parsedScope.corrupted;
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    enabled: scopeCorrupted ? false : asBool(row.enabled),
    scope: parsedScope.scope,
    ...(scopeCorrupted ? { scopeCorrupted: true } : {}),
    ...(row.coordinator_session_id ? { coordinatorSessionId: row.coordinator_session_id } : {}),
    deterministicOnly: asBool(row.deterministic_only),
    defaultPrompt: row.default_prompt,
    debounceSeconds: Number(row.debounce_seconds),
    maxWaitSeconds:
      row.max_wait_seconds !== undefined && row.max_wait_seconds !== null
        ? Number(row.max_wait_seconds)
        : briefingLimits.defaultMaxWaitSeconds,
    maxBatchSize:
      row.max_batch_size !== undefined && row.max_batch_size !== null
        ? Number(row.max_batch_size)
        : briefingLimits.defaultMaxBatchSize,
    allowAutoReply: asBool(row.allow_auto_reply),
    morningEnabled: asBool(row.morning_enabled),
    morningTime: row.morning_time,
    eveningEnabled: asBool(row.evening_enabled),
    eveningTime: row.evening_time,
    ...(row.custom_cron ? { customCron: row.custom_cron } : {}),
    timezone: row.timezone,
    notifyDigestEnabled: asBool(row.notify_digest_enabled),
    ...(row.last_digest_at ? { lastDigestAt: row.last_digest_at } : {}),
    lastDigestStatus: (row.last_digest_status || 'idle') as BriefingDigestStatus,
    ...(row.last_digest_error ? { lastDigestError: row.last_digest_error } : {}),
    ...(row.last_digest_error_code ? { lastDigestErrorCode: row.last_digest_error_code } : {}),
    consecutiveFailures: Number(row.consecutive_failures ?? 0),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToDigestState(row: BriefingDigestRow): BriefingDigestState {
  return {
    ownerId: row.owner_id,
    ...(row.coordinator_id ? { coordinatorId: row.coordinator_id } : {}),
    status: row.status as BriefingDigestState['status'],
    ...(row.last_run_at ? { lastRunAt: row.last_run_at } : {}),
    ...(row.last_success_at ? { lastSuccessAt: row.last_success_at } : {}),
    ...(row.last_trigger
      ? { lastTrigger: row.last_trigger as BriefingDigestState['lastTrigger'] }
      : {}),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    ...(row.last_error_code ? { lastErrorCode: row.last_error_code } : {}),
    consecutiveFailures: Number(row.consecutive_failures),
    pendingBufferCount: Number(row.pending_buffer_count),
    ...(row.next_scheduled_at ? { nextScheduledAt: row.next_scheduled_at } : {}),
    updatedAt: row.updated_at,
  };
}

export function rowToItem(row: BriefingItemRow): BriefingItem {
  let suggestedOptions: string[] = [];
  if (row.suggested_options_json) {
    try {
      const parsed = JSON.parse(row.suggested_options_json) as unknown;
      if (Array.isArray(parsed)) {
        suggestedOptions = parsed.filter((v): v is string => typeof v === 'string');
      }
    } catch (err) {
      console.warn(
        `[pier.briefing] Malformed suggested_options_json for item=${row.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      suggestedOptions = [];
    }
  }
  let metadata: Record<string, unknown> | undefined;
  if (row.metadata_json) {
    try {
      const parsed = JSON.parse(row.metadata_json) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        metadata = parsed as Record<string, unknown>;
      }
    } catch (err) {
      console.warn(
        `[pier.briefing] Malformed metadata_json for item=${row.id}: ${err instanceof Error ? err.message : String(err)}`,
      );
      metadata = undefined;
    }
  }
  const priority = row.priority as BriefingPriority;
  const bucket = (row.bucket || priorityToBucket(priority)) as BriefingBucket;
  const triageStatus = (row.triage_status || 'triaged') as BriefingTriageStatus;
  return {
    id: row.id,
    ownerId: row.owner_id,
    ...(row.coordinator_id ? { coordinatorId: row.coordinator_id } : {}),
    dedupeKey: row.dedupe_key,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    ...(row.group_title ? { groupTitle: row.group_title } : {}),
    ...(row.turn_id ? { turnId: row.turn_id } : {}),
    source: row.source as BriefingSource,
    bucket,
    priority,
    reason: row.reason,
    title: row.title,
    summary: row.summary,
    ...(row.raw_text ? { rawText: row.raw_text } : {}),
    triageStatus,
    ...(row.triage_reason ? { triageReason: row.triage_reason } : {}),
    ...(row.matched_rule_id ? { matchedRuleId: row.matched_rule_id } : {}),
    ...(row.triage_error ? { triageError: row.triage_error } : {}),
    suggestedOptions,
    ...(row.recommended_action ? { recommendedAction: row.recommended_action } : {}),
    status: row.status as BriefingItemStatus,
    ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
    ...(row.last_request_id ? { lastRequestId: row.last_request_id } : {}),
    ...(row.active_since ? { activeSince: row.active_since } : {}),
    ...(row.event_cursor !== undefined &&
    row.event_cursor !== null &&
    Number.isFinite(Number(row.event_cursor))
      ? { eventCursor: Number(row.event_cursor) }
      : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const nonEmptyStrArraySchema = z.array(z.string().trim().min(1)).optional();

const storedInboxRuleConfigSchema = z.strictObject({
  sourceRoles: z.array(z.enum(inboxSourceRoles)).optional(),
  agents: nonEmptyStrArraySchema,
  deviceIds: nonEmptyStrArraySchema,
  cwdPrefixes: nonEmptyStrArraySchema,
  includeSessionIds: nonEmptyStrArraySchema,
  groupIds: nonEmptyStrArraySchema,
  includeSubgroups: z.boolean().optional(),
  excludeGroupIds: nonEmptyStrArraySchema,
  excludeSessionIds: nonEmptyStrArraySchema,
  extraSessionIds: nonEmptyStrArraySchema,
  matchKeywords: nonEmptyStrArraySchema,
  ignoreKeywords: nonEmptyStrArraySchema,
  includeTurnFailed: z.boolean().optional(),
  includeStandaloneWhenNoTopology: z.boolean().optional(),
  targetSessionId: z.string().trim().min(1).optional(),
});

function nonEmptyList<T>(arr?: readonly T[]): T[] | undefined {
  return arr && arr.length > 0 ? [...arr] : undefined;
}

function makeCorruptedRule(row: BriefingInboxRuleRow): InboxFilterRule {
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    enabled: false,
    corrupted: true,
    priority: Number(row.priority),
    sourceMode: (row.source_mode || 'leads') as InboxRuleSourceMode,
    action: (row.action || 'triage') as InboxRuleAction,
    coordinatorId: row.coordinator_id || 'global',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToInboxRule(row: BriefingInboxRuleRow): InboxFilterRule {
  if (typeof row.config_json === 'string' && row.config_json.trim() === '') {
    return makeCorruptedRule(row);
  }
  let rawParsed: unknown = {};
  if (typeof row.config_json === 'string') {
    try {
      rawParsed = JSON.parse(row.config_json) as unknown;
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      console.warn(
        `[pier.briefing] Corrupted inbox rule config_json for rule=${row.id} owner=${row.owner_id}: ${reason}`,
      );
      return makeCorruptedRule(row);
    }
  }
  const validated = storedInboxRuleConfigSchema.safeParse(rawParsed);
  if (!validated.success) {
    return makeCorruptedRule(row);
  }
  const cfg = validated.data;
  const sourceRoles = nonEmptyList(cfg.sourceRoles);
  const agents = nonEmptyList(cfg.agents);
  const deviceIds = nonEmptyList(cfg.deviceIds);
  const cwdPrefixes = nonEmptyList(cfg.cwdPrefixes);
  const includeSessionIds = nonEmptyList(cfg.includeSessionIds);
  const groupIds = nonEmptyList(cfg.groupIds);
  const excludeGroupIds = nonEmptyList(cfg.excludeGroupIds);
  const excludeSessionIds = nonEmptyList(cfg.excludeSessionIds);
  const extraSessionIds = nonEmptyList(cfg.extraSessionIds);
  const matchKeywords = nonEmptyList(cfg.matchKeywords);
  const ignoreKeywords = nonEmptyList(cfg.ignoreKeywords);
  const targetSessionId = cfg.targetSessionId;

  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    enabled: asBool(row.enabled),
    priority: Number(row.priority),
    ...(sourceRoles && { sourceRoles }),
    sourceMode: (row.source_mode || 'leads') as InboxRuleSourceMode,
    ...(agents && { agents }),
    ...(deviceIds && { deviceIds }),
    ...(cwdPrefixes && { cwdPrefixes }),
    ...(includeSessionIds && { includeSessionIds }),
    ...(groupIds && { groupIds }),
    includeSubgroups: cfg.includeSubgroups ?? true,
    ...(excludeGroupIds && { excludeGroupIds }),
    ...(excludeSessionIds && { excludeSessionIds }),
    ...(extraSessionIds && { extraSessionIds }),
    ...(matchKeywords && { matchKeywords }),
    ...(ignoreKeywords && { ignoreKeywords }),
    includeTurnFailed: cfg.includeTurnFailed ?? true,
    includeStandaloneWhenNoTopology: cfg.includeStandaloneWhenNoTopology ?? true,
    action: (row.action || 'triage') as InboxRuleAction,
    coordinatorId: row.coordinator_id || 'global',
    ...(targetSessionId && { targetSessionId }),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function inboxRuleToConfigJson(rule: InboxFilterRule): string {
  return JSON.stringify({
    ...(rule.sourceRoles?.length ? { sourceRoles: rule.sourceRoles } : {}),
    ...(rule.agents?.length ? { agents: rule.agents } : {}),
    ...(rule.deviceIds?.length ? { deviceIds: rule.deviceIds } : {}),
    ...(rule.cwdPrefixes?.length ? { cwdPrefixes: rule.cwdPrefixes } : {}),
    ...(rule.includeSessionIds?.length ? { includeSessionIds: rule.includeSessionIds } : {}),
    ...(rule.groupIds?.length ? { groupIds: rule.groupIds } : {}),
    includeSubgroups: rule.includeSubgroups !== false,
    ...(rule.excludeGroupIds?.length ? { excludeGroupIds: rule.excludeGroupIds } : {}),
    ...(rule.excludeSessionIds?.length ? { excludeSessionIds: rule.excludeSessionIds } : {}),
    ...(rule.extraSessionIds?.length ? { extraSessionIds: rule.extraSessionIds } : {}),
    ...(rule.matchKeywords?.length ? { matchKeywords: rule.matchKeywords } : {}),
    ...(rule.ignoreKeywords?.length ? { ignoreKeywords: rule.ignoreKeywords } : {}),
    includeTurnFailed: rule.includeTurnFailed !== false,
    includeStandaloneWhenNoTopology: rule.includeStandaloneWhenNoTopology !== false,
    ...(rule.targetSessionId ? { targetSessionId: rule.targetSessionId } : {}),
  });
}

export function rowToTriageQueueEntry(row: BriefingTriageQueueRow): BriefingTriageQueueEntry {
  return {
    id: row.id,
    seq: Number(row.seq ?? 0),
    ownerId: row.owner_id,
    coordinatorId: row.coordinator_id,
    itemId: row.item_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    status: row.status as BriefingQueueItemStatus,
    availableAt: row.available_at,
    enqueuedAt: row.enqueued_at,
    ...(row.batch_id ? { batchId: row.batch_id } : {}),
    ...(row.dispatch_request_id ? { dispatchRequestId: row.dispatch_request_id } : {}),
    attempts: Number(row.attempts ?? 0),
    ...(row.last_error ? { lastError: row.last_error } : {}),
    updatedAt: row.updated_at,
  };
}

export function rowToWatermark(row: BriefingWatermarkRow): BriefingWatermark {
  return {
    ownerId: row.owner_id,
    coordinatorId: row.coordinator_id,
    sessionId: row.session_id,
    lastProcessedTurnId: row.last_processed_turn_id,
    lastEventAt: row.last_event_at,
    updatedAt: row.updated_at,
  };
}

export function rowToBuffer(row: BriefingBufferRow): BriefingBufferEntry {
  return {
    id: row.id,
    ownerId: row.owner_id,
    coordinatorId: row.coordinator_id,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    ...(row.group_title ? { groupTitle: row.group_title } : {}),
    turnId: row.turn_id,
    excerpt: row.excerpt,
    eventAt: row.event_at,
    ...(row.consumed_at ? { consumedAt: row.consumed_at } : {}),
    createdAt: row.created_at,
  };
}

export function rowToMemory(row: BriefingMemoryRow): BriefingMemoryEntry {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ...(row.coordinator_id ? { coordinatorId: row.coordinator_id } : {}),
    key: row.key,
    title: row.title,
    content: row.content,
    updatedBy: row.updated_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function rowToAudit(row: BriefingAuditRow): BriefingAuditRecord {
  return {
    id: row.id,
    ownerId: row.owner_id,
    ...(row.coordinator_id ? { coordinatorId: row.coordinator_id } : {}),
    ...(row.session_id ? { sessionId: row.session_id } : {}),
    ...(row.session_title ? { sessionTitle: row.session_title } : {}),
    action: row.action,
    summary: row.summary,
    ...(row.request_id ? { requestId: row.request_id } : {}),
    createdAt: row.created_at,
  };
}
