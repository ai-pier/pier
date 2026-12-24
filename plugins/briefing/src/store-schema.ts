import {
  parseCoordinatorScopeJson,
  type BriefingAuditRecord,
  type BriefingBufferEntry,
  type BriefingCoordinator,
  type BriefingCounts,
  type BriefingDigestState,
  type BriefingDigestStatus,
  type BriefingItem,
  type BriefingItemStatus,
  type BriefingMemoryEntry,
  type BriefingOwnerPrefs,
  type BriefingPriority,
  type BriefingSource,
  type BriefingWatermark,
} from './model.ts';

export type MaybePromise<T> = T | Promise<T>;

export interface UpsertBriefingItemInput {
  ownerId: string;
  /** Empty string '' for shared deterministic items; concrete coordinator ID for AI items. */
  coordinatorId?: string;
  dedupeKey: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  source: BriefingSource;
  priority: BriefingPriority;
  reason: string;
  title: string;
  summary: string;
  suggestedOptions?: readonly string[];
  recommendedAction?: string;
  metadata?: Record<string, unknown>;
  /** When true, reopens a previously resolved/dismissed item with the same dedupeKey. */
  reopenIfClosed?: boolean;
}

export interface ListBriefingItemsQuery {
  ownerId: string;
  /** When set, filters items matching this exact coordinator_id ('' for deterministic). */
  coordinatorId?: string;
  /** When set, returns items whose coordinator_id is in this list (e.g. ['', coordId]). */
  coordinatorIds?: readonly string[];
  statuses?: readonly BriefingItemStatus[];
  priority?: BriefingPriority;
  source?: BriefingSource;
  groupId?: string;
  sessionId?: string;
  limit?: number;
}

export interface AppendBufferInput {
  ownerId: string;
  coordinatorId: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  turnId: string;
  excerpt: string;
  eventAt: string;
}

export interface UpsertMemoryInput {
  ownerId: string;
  coordinatorId: string;
  key: string;
  title: string;
  content: string;
  updatedBy: string;
}

export interface RecordAuditInput {
  ownerId: string;
  coordinatorId: string;
  sessionId?: string;
  sessionTitle?: string;
  action: string;
  summary: string;
  requestId?: string;
}

export interface BriefingStoreLike {
  init?(): Promise<void>;
  close(): MaybePromise<void>;

  getOwnerPrefs(ownerId: string): MaybePromise<BriefingOwnerPrefs>;
  saveOwnerPrefs(prefs: BriefingOwnerPrefs): MaybePromise<BriefingOwnerPrefs>;
  listKnownOwners(): MaybePromise<string[]>;

  listCoordinators(ownerId: string): MaybePromise<BriefingCoordinator[]>;
  listAllCoordinators(): MaybePromise<BriefingCoordinator[]>;
  getCoordinator(ownerId: string, id: string): MaybePromise<BriefingCoordinator | undefined>;
  findCoordinatorsBySessionId(sessionId: string): MaybePromise<BriefingCoordinator[]>;
  saveCoordinator(coord: BriefingCoordinator): MaybePromise<BriefingCoordinator>;
  deleteCoordinator(ownerId: string, id: string): MaybePromise<boolean>;

  getDigestState(ownerId: string, coordinatorId: string): MaybePromise<BriefingDigestState>;
  saveDigestState(
    coordinatorId: string,
    state: BriefingDigestState,
  ): MaybePromise<BriefingDigestState>;

  upsertItem(input: UpsertBriefingItemInput): MaybePromise<BriefingItem>;
  getItem(ownerId: string, id: string): MaybePromise<BriefingItem | undefined>;
  getItemByDedupeKey?(
    ownerId: string,
    coordinatorId: string,
    dedupeKey: string,
  ): MaybePromise<BriefingItem | undefined>;
  listActiveDeterministicItems?(ownerId: string): MaybePromise<BriefingItem[]>;
  listItems(query: ListBriefingItemsQuery): MaybePromise<BriefingItem[]>;
  updateItemStatus(
    ownerId: string,
    id: string,
    patch: {
      status: BriefingItemStatus;
      snoozedUntil?: string | null;
      resolvedAt?: string | null;
      resolvedBy?: string | null;
      lastRequestId?: string | null;
    },
  ): MaybePromise<BriefingItem | undefined>;
  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: { reasons?: readonly string[]; onlySource?: BriefingSource },
  ): MaybePromise<number>;
  wakeSnoozedItems(ownerId: string, nowIso: string): MaybePromise<number>;
  countItems(ownerId: string, options?: { source?: BriefingSource }): MaybePromise<BriefingCounts>;

  getWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
  ): MaybePromise<BriefingWatermark | undefined>;
  setWatermark(
    ownerId: string,
    coordinatorId: string,
    sessionId: string,
    lastProcessedTurnId: string,
    lastEventAt: string,
  ): MaybePromise<BriefingWatermark>;

  appendBuffer(
    input: AppendBufferInput,
  ): MaybePromise<{ inserted: boolean; entry?: BriefingBufferEntry }>;
  listUnconsumedBuffer(
    ownerId: string,
    coordinatorId: string,
    limit?: number,
  ): MaybePromise<BriefingBufferEntry[]>;
  countUnconsumedBuffer(ownerId: string, coordinatorId: string): MaybePromise<number>;
  markBufferConsumed(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    consumedAt: string,
  ): MaybePromise<number>;

  listMemories(ownerId: string, coordinatorId: string): MaybePromise<BriefingMemoryEntry[]>;
  upsertMemory(input: UpsertMemoryInput): MaybePromise<BriefingMemoryEntry>;
  deleteMemory(ownerId: string, coordinatorId: string, key: string): MaybePromise<boolean>;

  recordAudit(input: RecordAuditInput): MaybePromise<BriefingAuditRecord>;
  listAudits(
    ownerId: string,
    coordinatorId: string,
    limit?: number,
  ): MaybePromise<BriefingAuditRecord[]>;
}

export interface BriefingOwnerPrefsRow {
  owner_id: string;
  overview_enabled: number | boolean;
  hint_dismissed_at: string | null;
  default_coordinator_id: string | null;
  updated_at: string;
}

export interface BriefingCoordinatorRow {
  id: string;
  owner_id: string;
  name: string;
  enabled: number | boolean;
  scope_json: string;
  coordinator_session_id: string | null;
  deterministic_only: number | boolean;
  default_prompt: string;
  debounce_seconds: number | string;
  morning_enabled: number | boolean;
  morning_time: string;
  evening_enabled: number | boolean;
  evening_time: string;
  custom_cron: string | null;
  timezone: string;
  notify_digest_enabled: number | boolean;
  last_digest_at: string | null;
  last_digest_status: string;
  last_digest_error: string | null;
  last_digest_error_code: string | null;
  consecutive_failures: number | string;
  created_at: string;
  updated_at: string;
}

export interface BriefingDigestRow {
  coordinator_id: string;
  owner_id: string;
  status: string;
  last_run_at: string | null;
  last_success_at: string | null;
  last_trigger: string | null;
  last_error: string | null;
  last_error_code: string | null;
  consecutive_failures: number | string;
  pending_buffer_count: number | string;
  next_scheduled_at: string | null;
  updated_at: string;
}

export interface BriefingItemRow {
  id: string;
  owner_id: string;
  coordinator_id: string;
  dedupe_key: string;
  session_id: string;
  session_title: string;
  group_id: string | null;
  group_title: string | null;
  source: string;
  priority: string;
  reason: string;
  title: string;
  summary: string;
  suggested_options_json: string | null;
  recommended_action: string | null;
  status: string;
  snoozed_until: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  last_request_id: string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface BriefingWatermarkRow {
  owner_id: string;
  coordinator_id: string;
  session_id: string;
  last_processed_turn_id: string;
  last_event_at: string;
  updated_at: string;
}

export interface BriefingBufferRow {
  id: string;
  owner_id: string;
  coordinator_id: string;
  session_id: string;
  session_title: string;
  group_id: string | null;
  group_title: string | null;
  turn_id: string;
  excerpt: string;
  event_at: string;
  consumed_at: string | null;
  created_at: string;
}

export interface BriefingMemoryRow {
  id: string;
  owner_id: string;
  coordinator_id: string;
  key: string;
  title: string;
  content: string;
  updated_by: string;
  created_at: string;
  updated_at: string;
}

export interface BriefingAuditRow {
  id: string;
  owner_id: string;
  coordinator_id: string;
  session_id: string | null;
  session_title: string | null;
  action: string;
  summary: string;
  request_id: string | null;
  created_at: string;
}

function asBool(val: number | boolean): boolean {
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
  return {
    id: row.id,
    ownerId: row.owner_id,
    name: row.name,
    enabled: asBool(row.enabled),
    scope: parseCoordinatorScopeJson(row.scope_json),
    ...(row.coordinator_session_id ? { coordinatorSessionId: row.coordinator_session_id } : {}),
    deterministicOnly: asBool(row.deterministic_only),
    defaultPrompt: row.default_prompt,
    debounceSeconds: Number(row.debounce_seconds),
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
    } catch {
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
    } catch {
      metadata = undefined;
    }
  }
  return {
    id: row.id,
    ownerId: row.owner_id,
    ...(row.coordinator_id ? { coordinatorId: row.coordinator_id } : {}),
    dedupeKey: row.dedupe_key,
    sessionId: row.session_id,
    sessionTitle: row.session_title,
    ...(row.group_id ? { groupId: row.group_id } : {}),
    ...(row.group_title ? { groupTitle: row.group_title } : {}),
    source: row.source as BriefingSource,
    priority: row.priority as BriefingPriority,
    reason: row.reason,
    title: row.title,
    summary: row.summary,
    suggestedOptions,
    ...(row.recommended_action ? { recommendedAction: row.recommended_action } : {}),
    status: row.status as BriefingItemStatus,
    ...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
    ...(row.resolved_at ? { resolvedAt: row.resolved_at } : {}),
    ...(row.resolved_by ? { resolvedBy: row.resolved_by } : {}),
    ...(row.last_request_id ? { lastRequestId: row.last_request_id } : {}),
    ...(metadata ? { metadata } : {}),
    createdAt: row.created_at,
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
