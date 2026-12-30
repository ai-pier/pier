import { randomBytes } from 'node:crypto';
import type {
  BriefingAuditRecord,
  BriefingBucket,
  BriefingBufferEntry,
  BriefingCoordinator,
  BriefingCoordinatorScope,
  BriefingCounts,
  BriefingDigestState,
  BriefingItem,
  BriefingItemStatus,
  BriefingMemoryEntry,
  BriefingOwnerPrefs,
  BriefingPriority,
  BriefingQueueItemStatus,
  BriefingSource,
  BriefingTriageQueueEntry,
  BriefingTriageStatus,
  BriefingWatermark,
  InboxFilterRule,
} from './model.ts';

export * from './store-mappers.ts';

export type MaybePromise<T> = T | Promise<T>;

export interface UpsertBriefingItemInput {
  ownerId: string;
  coordinatorId?: string;
  dedupeKey: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  turnId?: string;
  source: BriefingSource;
  bucket?: BriefingBucket;
  priority: BriefingPriority;
  reason: string;
  title: string;
  summary: string;
  rawText?: string;
  triageStatus?: BriefingTriageStatus;
  triageReason?: string;
  matchedRuleId?: string;
  triageError?: string | null;
  suggestedOptions?: readonly string[];
  recommendedAction?: string;
  activeSince?: string;
  eventCursor?: number;
  eventAt?: string;
  supersedeEarlierTurns?: boolean;
  metadata?: Record<string, unknown>;
  reopenIfClosed?: boolean;
}

export interface UpdateItemTriagePatch {
  bucket?: BriefingBucket;
  priority?: BriefingPriority;
  title?: string;
  summary?: string;
  triageStatus?: BriefingTriageStatus;
  triageReason?: string | null;
  triageError?: string | null;
  suggestedOptions?: readonly string[];
  status?: BriefingItemStatus;
  resolvedAt?: string | null;
  resolvedBy?: string | null;
  activeSince?: string | null;
  /** Atomic guard: only apply the update when the item is still open or snoozed. */
  onlyIfActive?: boolean;
}

export interface ListBriefingItemsQuery {
  ownerId: string;
  coordinatorId?: string;
  coordinatorIds?: readonly string[];
  statuses?: readonly BriefingItemStatus[];
  /**
   * Matches active inbox view semantics in SQL before LIMIT/OFFSET:
   * open items for action_needed/review/filtered, plus non-snoozed auto_handled items.
   */
  activeOnly?: boolean;
  bucket?: BriefingBucket;
  buckets?: readonly BriefingBucket[];
  priority?: BriefingPriority;
  source?: BriefingSource;
  groupId?: string;
  sessionId?: string;
  visibleSessionIds?: readonly string[];
  limit?: number;
  offset?: number;
}

export interface CountBriefingItemsQuery {
  ownerId: string;
  coordinatorIds?: readonly string[];
  source?: BriefingSource;
  visibleSessionIds?: readonly string[];
}

export interface IngestInboxMessageResult {
  inserted: boolean;
  item: BriefingItem;
  queueEntry?: BriefingTriageQueueEntry;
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

export interface EnqueueTriageInput {
  ownerId: string;
  coordinatorId: string;
  itemId: string;
  sessionId: string;
  turnId: string;
  availableAt: string;
  enqueuedAt: string;
}

export interface UpsertMemoryInput {
  ownerId: string;
  coordinatorId: string;
  key: string;
  title: string;
  content: string;
  updatedBy: string;
  /** When true, inserts atomically and auto-allocates a unique suffix on collision instead of overwriting. */
  createOnly?: boolean;
}

export function memoryCreateCandidateKey(requestedKey: string, attempt: number): string {
  if (attempt === 0) return requestedKey;
  if (attempt <= 50) {
    const match = requestedKey.match(/^(.*?)-(\d{1,12})$/);
    const rawStem = match && match[1] ? match[1] : requestedKey;
    const startNum = match ? Number.parseInt(match[2]!, 10) : 1;
    const tag = `-${startNum + attempt}`;
    const stem = rawStem.slice(0, Math.max(1, 64 - tag.length)) || 'pref';
    return `${stem}${tag}`;
  }
  const rawStem = requestedKey.replace(/-\d{1,12}$/, '') || requestedKey;
  const tag = `-${randomBytes(3).toString('hex')}`;
  const stem = rawStem.slice(0, Math.max(1, 64 - tag.length)) || 'pref';
  return `${stem}${tag}`;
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

export interface TriageQueueCounts {
  queued: number;
  processing: number;
  failed: number;
  oldestEnqueuedAt?: string;
  earliestAvailableAt?: string;
}

export interface ResolveItemsBySessionOptions {
  reasons?: readonly string[];
  onlySource?: BriefingSource;
  excludeTurnId?: string;
  resolvedAt?: string;
}

export interface SkipQueuedTriageBySessionOptions {
  excludeTurnId?: string;
}

export interface ExpectedActiveItemTarget {
  id: string;
  expectedActiveSince: string;
}

export interface MarkReviewItemsDoneResult {
  updated: number;
  sessionIds: string[];
  itemIds: string[];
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
  listItems(query: ListBriefingItemsQuery): MaybePromise<BriefingItem[]>;
  listActiveSessionIds(ownerId: string): MaybePromise<string[]>;
  listActiveItemsBySessionIds(
    ownerId: string,
    sessionIds: readonly string[],
  ): MaybePromise<BriefingItem[]>;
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
  updateItemTriage(
    ownerId: string,
    id: string,
    patch: UpdateItemTriagePatch,
  ): MaybePromise<BriefingItem | undefined>;
  resolveItemsBySession(
    ownerId: string,
    sessionId: string,
    resolvedBy: string,
    options?: ResolveItemsBySessionOptions,
  ): MaybePromise<number>;
  resolveItemsByIds(
    ownerId: string,
    targets: readonly ExpectedActiveItemTarget[],
    resolvedBy: string,
    resolvedAt: string,
  ): MaybePromise<{ resolved: number; skippedQueue: number }>;
  progressSessionTurn(
    ownerId: string,
    sessionId: string,
    newTurnId: string,
    resolvedBy: string,
    nowIso: string,
    options?: { eventCursor?: number; eventAt?: string },
  ): MaybePromise<{ resolved: number; skippedQueue: number }>;
  markReviewItemsDone(
    ownerId: string,
    coordinatorIds?: readonly string[],
  ): MaybePromise<MarkReviewItemsDoneResult>;
  wakeSnoozedItems(ownerId: string, nowIso: string): MaybePromise<number>;
  countItems(ownerId: string, options?: { source?: BriefingSource }): MaybePromise<BriefingCounts>;
  countItemsScoped(query: CountBriefingItemsQuery): MaybePromise<BriefingCounts>;
  ingestInboxMessage(
    itemInput: UpsertBriefingItemInput,
    queueInput?: Omit<EnqueueTriageInput, 'itemId'>,
  ): MaybePromise<IngestInboxMessageResult>;

  // Inbox filter rules
  listInboxRules(ownerId: string): MaybePromise<InboxFilterRule[]>;
  listAllInboxRules(): MaybePromise<InboxFilterRule[]>;
  getInboxRulesVersion(ownerId?: string): MaybePromise<string>;
  getInboxRule(ownerId: string, id: string): MaybePromise<InboxFilterRule | undefined>;
  saveInboxRule(rule: InboxFilterRule): MaybePromise<InboxFilterRule>;
  deleteInboxRule(ownerId: string, id: string): MaybePromise<boolean>;

  // Persistent FIFO triage queue
  enqueueTriageItem(
    input: EnqueueTriageInput,
  ): MaybePromise<{ inserted: boolean; entry?: BriefingTriageQueueEntry }>;
  listTriageQueue(
    ownerId: string,
    coordinatorId: string,
    statuses?: readonly BriefingQueueItemStatus[],
    limit?: number,
  ): MaybePromise<BriefingTriageQueueEntry[]>;
  getTriageQueueCounts(ownerId: string, coordinatorId: string): MaybePromise<TriageQueueCounts>;
  listDistinctQueuedCoordinators(): MaybePromise<Array<{ ownerId: string; coordinatorId: string }>>;
  listTriageBatchByBatchId(
    ownerId: string,
    batchId: string,
  ): MaybePromise<BriefingTriageQueueEntry[]>;
  listStaleProcessingEntries(): MaybePromise<BriefingTriageQueueEntry[]>;
  claimTriageBatch(
    ownerId: string,
    coordinatorId: string,
    batchId: string,
    dispatchRequestId: string,
    limit: number,
    nowIso: string,
    options?: { ignoreAvailableAt?: boolean },
  ): MaybePromise<BriefingTriageQueueEntry[]>;
  completeTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    nowIso: string,
    status?: 'done' | 'skipped',
  ): MaybePromise<number>;
  requeueOrFailTriageBatch(
    ownerId: string,
    coordinatorId: string,
    ids: readonly string[],
    error: string,
    maxAttempts: number,
    nextAvailableAt: string,
    nowIso: string,
  ): MaybePromise<{ requeued: string[]; failed: string[] }>;
  skipQueuedTriageBySession(
    ownerId: string,
    sessionId: string,
    nowIso: string,
    options?: SkipQueuedTriageBySessionOptions,
  ): MaybePromise<number>;
  skipQueuedTriageByItem(
    ownerId: string,
    itemId: string,
    nowIso: string,
    options?: { onlyQueued?: boolean },
  ): MaybePromise<number>;
  rebindUnassignedTriageQueue(
    ownerId: string,
    targetCoordinatorId: string,
    nowIso: string,
    scope?: BriefingCoordinatorScope,
  ): MaybePromise<number>;
  recoverStaleProcessingTriage(
    maxAttempts: number,
    nowIso: string,
  ): MaybePromise<{ recovered: number; failedItemIds: Array<{ ownerId: string; itemId: string }> }>;
  retryTriageItem(
    ownerId: string,
    itemId: string,
    coordinatorId: string,
    nowIso: string,
  ): MaybePromise<boolean>;
  pruneCompletedTriageQueue(olderThanIso: string): MaybePromise<number>;

  // Legacy watermarks & buffer (retained for compatibility)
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
  max_wait_seconds?: number | string | null;
  max_batch_size?: number | string | null;
  allow_auto_reply?: number | boolean | null;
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
  turn_id?: string | null;
  source: string;
  bucket?: string | null;
  priority: string;
  reason: string;
  title: string;
  summary: string;
  raw_text?: string | null;
  triage_status?: string | null;
  triage_reason?: string | null;
  matched_rule_id?: string | null;
  triage_error?: string | null;
  suggested_options_json: string | null;
  recommended_action: string | null;
  status: string;
  snoozed_until: string | null;
  resolved_at: string | null;
  resolved_by: string | null;
  last_request_id: string | null;
  active_since?: string | null;
  event_cursor?: number | string | null;
  metadata_json: string | null;
  created_at: string;
  updated_at: string;
}

export interface BriefingInboxRuleRow {
  id: string;
  owner_id: string;
  name: string;
  enabled: number | boolean;
  priority: number | string;
  source_mode: string;
  config_json: string;
  action: string;
  coordinator_id: string;
  created_at: string;
  updated_at: string;
}

export interface BriefingTriageQueueRow {
  id: string;
  seq?: number | string | null;
  owner_id: string;
  coordinator_id: string;
  item_id: string;
  session_id: string;
  turn_id: string;
  status: string;
  available_at: string;
  enqueued_at: string;
  batch_id: string | null;
  dispatch_request_id?: string | null;
  attempts: number | string;
  last_error: string | null;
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
