import type { Agent } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import type * as M from '../model.ts';
import type {
  LegacyInboxBackfillOptions,
  LegacyInboxBackfillResult,
} from './legacy-inbox-backfill.ts';
import type {
  ArmRouteWatchInput,
  ClaimWatchingRoutesCallbackInput,
  ListWatchingRoutesFilter,
  SettleWatchingRoutesInput,
} from './route-watch.ts';
import type {
  CaptainWatchCursorStore,
  ClaimWatchCursorPendingInput,
  ListWatchCursorsFilter,
  SettleWatchCursorInput,
  UpsertWatchCursorInput,
} from './watch-cursors.ts';

export type {
  ArmRouteWatchInput,
  CaptainWatchCursorStore,
  ClaimWatchCursorPendingInput,
  ClaimWatchingRoutesCallbackInput,
  LegacyInboxBackfillOptions,
  LegacyInboxBackfillResult,
  ListWatchCursorsFilter,
  ListWatchingRoutesFilter,
  SettleWatchCursorInput,
  SettleWatchingRoutesInput,
  UpsertWatchCursorInput,
};

export type MaybePromise<T> = T | Promise<T>;

export interface CreateCaptainInput {
  workspaceId: string;
  ownerId: string;
  id: string;
  name: string;
  enabled?: boolean;
  agent: Agent;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  cwd: string;
  sessionId?: string;
  generation?: number;
  scope?: M.CaptainScope;
}

export interface UpdateCaptainInput {
  name?: string;
  enabled?: boolean;
  agent?: Agent;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  cwd?: string;
  sessionId?: string | null;
  generation?: number;
  scope?: M.CaptainScope;
  policyRevision?: number;
}

export interface CreateGenerationInput {
  captainId: string;
  generation: number;
  createRequestId: string;
  sessionId?: string;
  state: M.CaptainGenerationState;
  channelOverride?: M.CaptainChannelOverride;
  seededAt?: string;
}

export interface AllocateNextGenerationInput {
  captainId: string;
  createRequestId: string;
  channelOverride?: M.CaptainChannelOverride;
}

export type AllocateNextGenerationResult =
  | { status: 'allocated'; generation: M.CaptainGeneration; fromGeneration: number }
  | { status: 'existing_request'; generation: M.CaptainGeneration; fromGeneration: number }
  | { status: 'in_flight'; generation: M.CaptainGeneration; fromGeneration: number }
  | { status: 'captain_not_found' };

export interface CommitHandoverGenerationInput {
  captainId: string;
  expectedFromGeneration: number;
  targetGeneration: number;
  newSessionId: string;
  channel: {
    agent: Agent;
    provider: string | null;
    model: string | null;
    effort: string | null;
    permissionMode: string | null;
    cwd: string;
    channelOverride?: M.CaptainChannelOverride | null;
  };
  initialTurn: {
    id: string;
    sourceTurnId: string;
    inputRequestId: string;
    inputRef: string;
  };
  subject?: PluginSubject;
  now?: string;
}

export type CommitHandoverGenerationResult =
  | { status: 'committed'; captain: M.CaptainInstance; generation: M.CaptainGeneration }
  | { status: 'already_committed'; captain: M.CaptainInstance; generation: M.CaptainGeneration }
  | {
      status: 'conflict';
      reason: 'generation_mismatch' | 'invalid_generation_state' | 'session_conflict';
      currentGeneration: number;
      expectedFromGeneration: number;
      captain: M.CaptainInstance;
    }
  | { status: 'not_found' };

export interface CreateTurnInput {
  id: string;
  captainId: string;
  generation: number;
  sourceTurnId: string;
  inputRequestId: string;
  inputRef: string;
  state?: M.CaptainTurnState;
}

export interface CreateRouteInput {
  id: string;
  captainId: string;
  generation: number;
  sourceTurnId: string;
  itemKey: string;
  action: M.CaptainRouteAction;
  state: M.CaptainRouteState;
  intentRef: string;
  targetMatterId?: string;
  targetSessionId?: string;
  requestId?: string;
}

export interface UpdateRouteInput {
  expectedVersion: number;
  state?: M.CaptainRouteState;
  action?: M.CaptainRouteAction;
  targetMatterId?: string | null;
  targetSessionId?: string | null;
  requestId?: string;
  receipt?: M.CaptainRouteReceipt | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface CreateChoiceInput {
  id: string;
  routeId: string;
  captainId: string;
  sourceTurnId: string;
  options: M.CaptainChoiceOption[];
  reason: M.CaptainChoiceReason;
  expiresAt?: string;
}

export interface CreateInboxItemInput {
  id: string;
  captainId: string;
  ownerId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle?: string;
  sourceTurnId: string;
  sourceMessageId?: string;
  dedupeKey?: string;
  eventCursor?: number;
  bucket: M.CaptainInboxBucket;
  priority: M.CaptainInboxPriority;
  severity?: M.CaptainDecisionSeverity;
  sourceKind?: M.CaptainDecisionSourceKind;
  question?: string;
  whyNeedsUser?: string;
  evidence?: string[];
  options?: M.CaptainDecisionOption[];
  triageReason?: string;
  verdict?: M.CaptainTriageVerdict;
  summary: string;
  detailRef?: string;
  peerSourceSessionId?: string;
}

export interface UpsertSelfInboxItemInput {
  id: string;
  captainId: string;
  ownerId: string;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle?: string;
  sourceTurnId?: string;
  sourceMessageId?: string;
  dedupeKey?: string;
  priority: M.CaptainInboxPriority;
  severity: M.CaptainDecisionSeverity;
  question: string;
  whyNeedsUser?: string;
  evidence?: string[];
  options?: M.CaptainDecisionOption[];
  summary: string;
}

export interface UpsertSelfInboxItemResult {
  item: M.CaptainInboxItem;
  created: boolean;
  updated: boolean;
}

export type ResolveInboxExternallyPatch =
  | {
      state: Extract<M.CaptainInboxState, 'resolved_externally' | 'superseded'>;
      closeReason: string;
      triageReason?: string;
      supersededByItemId?: string;
    }
  | {
      state: Extract<M.CaptainInboxState, 'resolved_externally' | 'superseded'>;
      closeReason?: string;
      /** @deprecated Legacy alias preserved for caller compatibility; persisted into `close_reason` without overwriting `triage_reason`. */
      triageReason: string;
      supersededByItemId?: string;
    };

export interface UpdateInboxStatePatch {
  state: M.CaptainInboxState;
  snoozeUntil?: string | null;
  replyRequestId?: string | null;
  closeReason?: string | null;
  supersededByItemId?: string | null;
  question?: string;
}

export interface FindRecentParentDecisionInput {
  captainId: string;
  peerSourceSessionId: string;
  parentMatterIds?: readonly string[];
  sinceIso: string;
}

export interface SupersedeOpenL1InboxInput {
  captainId: string;
  sessionIds: readonly string[];
  sinceIso: string;
  supersededByItemId: string;
  closeReason: string;
  excludeItemId?: string;
}

export interface CreateTriagePolicyInput {
  id: string;
  ownerSubject: string;
  captainId?: string;
  matterId?: string;
  patternKind: M.CaptainTriagePolicyPatternKind;
  patternValue: string;
  action: M.CaptainTriagePolicyAction;
  note?: string;
}

export interface CreateDigestEntryInput {
  id: string;
  captainId: string;
  ownerId: string;
  matterId?: string;
  matterTitle?: string;
  sessionId?: string;
  sourceTurnId?: string;
  title: string;
  summary: string;
  kind: M.CaptainDigestEntryKind;
  actor?: M.CaptainDigestActor;
  action?: M.CaptainDigestAction;
  basis?: string;
  outcome?: string;
  needsLook?: boolean;
  createdAt?: string;
}

export interface ListDigestEntriesCursor {
  createdAt: string;
  id: string;
}

export interface ListDigestEntriesFilter {
  ownerId: string;
  captainId?: string;
  since?: string;
  actors?: readonly M.CaptainDigestActor[];
  limit?: number;
  before?: ListDigestEntriesCursor;
}

export interface DigestArchiveStats {
  total: number;
  unseenCount: number;
  needsLook: boolean;
}

export interface ListInboxItemsFilter {
  captainId?: string;
  ownerId?: string;
  matterId?: string;
  sessionId?: string;
  peerSourceSessionId?: string;
  sourceKind?: M.CaptainDecisionSourceKind;
  state?: M.CaptainInboxState;
  states?: readonly M.CaptainInboxState[];
  verdict?: M.CaptainTriageVerdict;
  limit?: number;
}

export interface OpenActionableInboxCountRow {
  matterId: string;
  sessionId: string;
  count: number;
}

export interface CaptainStore extends CaptainWatchCursorStore {
  init?(): Promise<void>;
  close(): MaybePromise<void>;
  getRevision(): MaybePromise<number>;

  // Captains & preferences
  listCaptains(filter?: {
    workspaceId?: string;
    ownerId?: string;
  }): MaybePromise<M.CaptainInstance[]>;
  getCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
  ): MaybePromise<M.CaptainInstance | undefined>;
  getCaptainById(id: string): MaybePromise<M.CaptainInstance | undefined>;
  getCaptainBySessionId(sessionId: string): MaybePromise<M.CaptainInstance | undefined>;
  createCaptain(input: CreateCaptainInput): MaybePromise<M.CaptainInstance>;
  updateCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
    patch: UpdateCaptainInput,
  ): MaybePromise<M.CaptainInstance | undefined>;
  deleteCaptain(workspaceId: string, ownerId: string, id: string): MaybePromise<boolean>;
  getPreference(
    workspaceId: string,
    ownerId: string,
  ): MaybePromise<M.CaptainPreference | undefined>;
  setDefaultCaptain(
    workspaceId: string,
    ownerId: string,
    defaultCaptainId: string | null,
  ): MaybePromise<M.CaptainPreference>;

  // Generations (tracks active + retired sessions for anti-loop & succession)
  createGeneration(input: CreateGenerationInput): MaybePromise<M.CaptainGeneration>;
  allocateNextGeneration(
    input: AllocateNextGenerationInput,
  ): MaybePromise<AllocateNextGenerationResult>;
  commitHandoverGeneration(
    input: CommitHandoverGenerationInput,
  ): MaybePromise<CommitHandoverGenerationResult>;
  getGenerationByRequestId(createRequestId: string): MaybePromise<M.CaptainGeneration | undefined>;
  getGenerationBySessionId(sessionId: string): MaybePromise<M.CaptainGeneration | undefined>;
  listGenerations(captainId: string): MaybePromise<M.CaptainGeneration[]>;
  listAllCaptainSessionIds(): MaybePromise<string[]>;
  updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: M.CaptainGenerationState;
      channelOverride?: M.CaptainChannelOverride | null;
      seededAt?: string;
      retiredAt?: string;
    },
  ): MaybePromise<M.CaptainGeneration | undefined>;

  // Persisted recoverable subjects (no bearer/sensitive headers)
  saveSubject(captainId: string, subject: PluginSubject): MaybePromise<M.CaptainSubjectRecord>;
  getSubject(captainId: string): MaybePromise<M.CaptainSubjectRecord | undefined>;

  // Policy memory
  listPolicies(captainId: string): MaybePromise<M.CaptainPolicyEntry[]>;
  upsertPolicy(captainId: string, key: string, value: string): MaybePromise<M.CaptainPolicyEntry>;
  deletePolicy(captainId: string, key: string): MaybePromise<boolean>;

  // Turns
  createTurn(input: CreateTurnInput): MaybePromise<M.CaptainTurnRecord>;
  getTurnByRequestId(inputRequestId: string): MaybePromise<M.CaptainTurnRecord | undefined>;
  getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): MaybePromise<M.CaptainTurnRecord | undefined>;
  getLatestTurn(
    captainId: string,
    generation: number,
  ): MaybePromise<M.CaptainTurnRecord | undefined>;
  updateTurnState(
    id: string,
    state: M.CaptainTurnState,
  ): MaybePromise<M.CaptainTurnRecord | undefined>;

  // Routes & optimistic claiming
  createRoute(
    input: CreateRouteInput,
  ): MaybePromise<{ route: M.CaptainRouteRecord; created: boolean }>;
  getRoute(id: string): MaybePromise<M.CaptainRouteRecord | undefined>;
  getRouteByKey(
    captainId: string,
    generation: number,
    sourceTurnId: string,
    itemKey: string,
  ): MaybePromise<M.CaptainRouteRecord | undefined>;
  getRouteByRequestId(requestId: string): MaybePromise<M.CaptainRouteRecord | undefined>;
  listRoutes(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    states?: readonly M.CaptainRouteState[];
    limit?: number;
  }): MaybePromise<M.CaptainRouteRecord[]>;
  claimRoute(
    id: string,
    expectedVersion: number,
    patch: {
      state: 'claimed' | 'dispatching';
      requestId?: string;
      action?: M.CaptainRouteAction;
      targetMatterId?: string;
      targetSessionId?: string;
    },
  ): MaybePromise<M.CaptainRouteRecord | undefined>;
  updateRoute(id: string, patch: UpdateRouteInput): MaybePromise<M.CaptainRouteRecord | undefined>;
  armRouteWatch(input: ArmRouteWatchInput): MaybePromise<M.CaptainRouteRecord | undefined>;
  listWatchingRoutes(filter?: ListWatchingRoutesFilter): MaybePromise<M.CaptainRouteRecord[]>;
  claimWatchingRoutesCallback(
    input: ClaimWatchingRoutesCallbackInput,
  ): MaybePromise<M.CaptainRouteRecord[]>;
  settleWatchingRoutes(input: SettleWatchingRoutesInput): MaybePromise<M.CaptainRouteRecord[]>;

  // Choices & optimistic claiming
  createChoice(input: CreateChoiceInput): MaybePromise<M.CaptainChoiceRecord>;
  getChoice(id: string): MaybePromise<M.CaptainChoiceRecord | undefined>;
  getPendingChoiceByRouteId(routeId: string): MaybePromise<M.CaptainChoiceRecord | undefined>;
  listChoices(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    state?: M.CaptainChoiceState;
    limit?: number;
  }): MaybePromise<M.CaptainChoiceRecord[]>;
  claimChoice(
    id: string,
    captainId: string,
    optionId: string,
    expectedVersion: number,
  ): MaybePromise<M.CaptainChoiceRecord | undefined>;
  settleChoice(
    id: string,
    expectedVersion: number,
    state: 'resolved' | 'cancelled' | 'expired',
  ): MaybePromise<M.CaptainChoiceRecord | undefined>;

  // Inbox & optimistic reply claiming
  createInboxItem(
    input: CreateInboxItemInput,
  ): MaybePromise<{ item: M.CaptainInboxItem; created: boolean }>;
  upsertSelfInboxItem(input: UpsertSelfInboxItemInput): MaybePromise<UpsertSelfInboxItemResult>;
  getInboxItem(id: string): MaybePromise<M.CaptainInboxItem | undefined>;
  listInboxItems(filter?: ListInboxItemsFilter): MaybePromise<M.CaptainInboxItem[]>;
  countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): MaybePromise<OpenActionableInboxCountRow[]>;
  listOpenInboxBySession(sessionId: string): MaybePromise<M.CaptainInboxItem[]>;
  listOpenInboxByDelegation(delegationId: string): MaybePromise<M.CaptainInboxItem[]>;
  findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): MaybePromise<M.CaptainInboxItem | undefined>;
  findRecentParentDecisionByPeerSource(
    input: FindRecentParentDecisionInput,
  ): MaybePromise<M.CaptainInboxItem | undefined>;
  supersedeOpenL1InboxBySessions(
    input: SupersedeOpenL1InboxInput,
  ): MaybePromise<M.CaptainInboxItem[]>;
  resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: ResolveInboxExternallyPatch,
  ): MaybePromise<M.CaptainInboxItem | undefined>;
  backfillLegacyUntriagedInbox(
    options?: LegacyInboxBackfillOptions,
  ): MaybePromise<LegacyInboxBackfillResult>;
  claimInboxReply(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): MaybePromise<M.CaptainInboxItem | undefined>;
  releaseInboxReplyClaim(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): MaybePromise<M.CaptainInboxItem | undefined>;
  updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: UpdateInboxStatePatch,
  ): MaybePromise<M.CaptainInboxItem | undefined>;

  // Triage queue
  enqueueTriage(
    captainId: string,
    itemId: string,
    availableAt: string,
  ): MaybePromise<M.CaptainTriageQueueItem>;
  claimNextTriageBatch(
    captainId: string,
    nowIso: string,
    batchId: string,
    maxItems: number,
  ): MaybePromise<M.CaptainTriageQueueItem[]>;
  completeTriageBatch(
    batchId: string,
    state: Extract<M.CaptainTriageState, 'completed' | 'failed'>,
  ): MaybePromise<void>;
  listQueuedTriage(captainId?: string): MaybePromise<M.CaptainTriageQueueItem[]>;

  // Triage policy memory & digest archive (v2 symmetric)
  createTriagePolicy(
    input: CreateTriagePolicyInput,
  ): MaybePromise<{ policy: M.CaptainTriagePolicy; created: boolean }>;
  getTriagePolicy(id: string): MaybePromise<M.CaptainTriagePolicy | undefined>;
  listTriagePolicies(filter: {
    ownerSubject: string;
    captainId?: string;
    matterId?: string;
    includeGlobal?: boolean;
  }): MaybePromise<M.CaptainTriagePolicy[]>;
  deleteTriagePolicy(ownerSubject: string, id: string): MaybePromise<boolean>;
  createDigestEntry(
    input: CreateDigestEntryInput,
  ): MaybePromise<{ entry: M.CaptainDigestEntry; created: boolean }>;
  listDigestEntries(filter: ListDigestEntriesFilter): MaybePromise<M.CaptainDigestEntry[]>;
  countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): MaybePromise<DigestArchiveStats>;
  markDigestEntriesSeen(ownerId: string, captainId?: string): MaybePromise<number>;

  // Event cursor & outbox
  getCursor(workspaceId: string, consumer: string): MaybePromise<M.CaptainCursorRecord | undefined>;
  saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): MaybePromise<M.CaptainCursorRecord>;
  recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: M.CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): MaybePromise<M.CaptainOutboxRecord>;
  markOutboxPublished(eventKey: string): MaybePromise<void>;
}
