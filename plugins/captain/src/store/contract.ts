import type { Agent } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import type {
  CaptainChannelOverride,
  CaptainChoiceOption,
  CaptainChoiceReason,
  CaptainChoiceRecord,
  CaptainChoiceState,
  CaptainCursorRecord,
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainDigestEntry,
  CaptainDigestEntryKind,
  CaptainEventType,
  CaptainGeneration,
  CaptainGenerationState,
  CaptainInboxBucket,
  CaptainInboxItem,
  CaptainInboxPriority,
  CaptainInboxState,
  CaptainInstance,
  CaptainOutboxRecord,
  CaptainPolicyEntry,
  CaptainPreference,
  CaptainRouteAction,
  CaptainRouteReceipt,
  CaptainRouteRecord,
  CaptainRouteState,
  CaptainScope,
  CaptainSubjectRecord,
  CaptainTriagePolicy,
  CaptainTriagePolicyAction,
  CaptainTriagePolicyPatternKind,
  CaptainTriageQueueItem,
  CaptainTriageState,
  CaptainTriageVerdict,
  CaptainTurnRecord,
  CaptainTurnState,
} from '../model.ts';

import type {
  LegacyInboxBackfillOptions,
  LegacyInboxBackfillResult,
} from './legacy-inbox-backfill.ts';

export type { LegacyInboxBackfillOptions, LegacyInboxBackfillResult };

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
  scope?: CaptainScope;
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
  scope?: CaptainScope;
  policyRevision?: number;
}

export interface CreateGenerationInput {
  captainId: string;
  generation: number;
  createRequestId: string;
  sessionId?: string;
  state: CaptainGenerationState;
  channelOverride?: CaptainChannelOverride;
  seededAt?: string;
}

export interface AllocateNextGenerationInput {
  captainId: string;
  createRequestId: string;
  channelOverride?: CaptainChannelOverride;
}

export type AllocateNextGenerationResult =
  | { status: 'allocated'; generation: CaptainGeneration; fromGeneration: number }
  | { status: 'existing_request'; generation: CaptainGeneration; fromGeneration: number }
  | { status: 'in_flight'; generation: CaptainGeneration; fromGeneration: number }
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
    channelOverride?: CaptainChannelOverride | null;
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
  | { status: 'committed'; captain: CaptainInstance; generation: CaptainGeneration }
  | { status: 'already_committed'; captain: CaptainInstance; generation: CaptainGeneration }
  | {
      status: 'conflict';
      reason: 'generation_mismatch' | 'invalid_generation_state' | 'session_conflict';
      currentGeneration: number;
      expectedFromGeneration: number;
      captain: CaptainInstance;
    }
  | { status: 'not_found' };

export interface CreateTurnInput {
  id: string;
  captainId: string;
  generation: number;
  sourceTurnId: string;
  inputRequestId: string;
  inputRef: string;
  state?: CaptainTurnState;
}

export interface CreateRouteInput {
  id: string;
  captainId: string;
  generation: number;
  sourceTurnId: string;
  itemKey: string;
  action: CaptainRouteAction;
  state: CaptainRouteState;
  intentRef: string;
  targetMatterId?: string;
  targetSessionId?: string;
  requestId?: string;
}

export interface UpdateRouteInput {
  expectedVersion: number;
  state?: CaptainRouteState;
  action?: CaptainRouteAction;
  targetMatterId?: string | null;
  targetSessionId?: string | null;
  requestId?: string;
  receipt?: CaptainRouteReceipt | null;
  errorCode?: string | null;
  errorMessage?: string | null;
}

export interface CreateChoiceInput {
  id: string;
  routeId: string;
  captainId: string;
  sourceTurnId: string;
  options: CaptainChoiceOption[];
  reason: CaptainChoiceReason;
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
  bucket: CaptainInboxBucket;
  priority: CaptainInboxPriority;
  severity?: CaptainDecisionSeverity;
  sourceKind?: CaptainDecisionSourceKind;
  question?: string;
  whyNeedsUser?: string;
  evidence?: string[];
  options?: CaptainDecisionOption[];
  triageReason?: string;
  verdict?: CaptainTriageVerdict;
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
  priority: CaptainInboxPriority;
  severity: CaptainDecisionSeverity;
  question: string;
  whyNeedsUser?: string;
  evidence?: string[];
  options?: CaptainDecisionOption[];
  summary: string;
}

export interface UpsertSelfInboxItemResult {
  item: CaptainInboxItem;
  created: boolean;
  updated: boolean;
}

export type ResolveInboxExternallyPatch =
  | {
      state: Extract<CaptainInboxState, 'resolved_externally' | 'superseded'>;
      closeReason: string;
      triageReason?: string;
      supersededByItemId?: string;
    }
  | {
      state: Extract<CaptainInboxState, 'resolved_externally' | 'superseded'>;
      closeReason?: string;
      /** @deprecated Legacy alias preserved for caller compatibility; persisted into `close_reason` without overwriting `triage_reason`. */
      triageReason: string;
      supersededByItemId?: string;
    };

export interface UpdateInboxStatePatch {
  state: CaptainInboxState;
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
  patternKind: CaptainTriagePolicyPatternKind;
  patternValue: string;
  action: CaptainTriagePolicyAction;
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
  kind: CaptainDigestEntryKind;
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
  sourceKind?: CaptainDecisionSourceKind;
  state?: CaptainInboxState;
  states?: readonly CaptainInboxState[];
  verdict?: CaptainTriageVerdict;
  limit?: number;
}

export interface OpenActionableInboxCountRow {
  matterId: string;
  sessionId: string;
  count: number;
}

export interface CaptainStore {
  init?(): Promise<void>;
  close(): MaybePromise<void>;
  getRevision(): MaybePromise<number>;

  // Captains & preferences
  listCaptains(filter?: {
    workspaceId?: string;
    ownerId?: string;
  }): MaybePromise<CaptainInstance[]>;
  getCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
  ): MaybePromise<CaptainInstance | undefined>;
  getCaptainById(id: string): MaybePromise<CaptainInstance | undefined>;
  getCaptainBySessionId(sessionId: string): MaybePromise<CaptainInstance | undefined>;
  createCaptain(input: CreateCaptainInput): MaybePromise<CaptainInstance>;
  updateCaptain(
    workspaceId: string,
    ownerId: string,
    id: string,
    patch: UpdateCaptainInput,
  ): MaybePromise<CaptainInstance | undefined>;
  deleteCaptain(workspaceId: string, ownerId: string, id: string): MaybePromise<boolean>;
  getPreference(workspaceId: string, ownerId: string): MaybePromise<CaptainPreference | undefined>;
  setDefaultCaptain(
    workspaceId: string,
    ownerId: string,
    defaultCaptainId: string | null,
  ): MaybePromise<CaptainPreference>;

  // Generations (tracks active + retired sessions for anti-loop & succession)
  createGeneration(input: CreateGenerationInput): MaybePromise<CaptainGeneration>;
  allocateNextGeneration(
    input: AllocateNextGenerationInput,
  ): MaybePromise<AllocateNextGenerationResult>;
  commitHandoverGeneration(
    input: CommitHandoverGenerationInput,
  ): MaybePromise<CommitHandoverGenerationResult>;
  getGenerationByRequestId(createRequestId: string): MaybePromise<CaptainGeneration | undefined>;
  getGenerationBySessionId(sessionId: string): MaybePromise<CaptainGeneration | undefined>;
  listGenerations(captainId: string): MaybePromise<CaptainGeneration[]>;
  listAllCaptainSessionIds(): MaybePromise<string[]>;
  updateGeneration(
    captainId: string,
    generation: number,
    patch: {
      sessionId?: string;
      state?: CaptainGenerationState;
      channelOverride?: CaptainChannelOverride | null;
      seededAt?: string;
      retiredAt?: string;
    },
  ): MaybePromise<CaptainGeneration | undefined>;

  // Persisted recoverable subjects (no bearer/sensitive headers)
  saveSubject(captainId: string, subject: PluginSubject): MaybePromise<CaptainSubjectRecord>;
  getSubject(captainId: string): MaybePromise<CaptainSubjectRecord | undefined>;

  // Policy memory
  listPolicies(captainId: string): MaybePromise<CaptainPolicyEntry[]>;
  upsertPolicy(captainId: string, key: string, value: string): MaybePromise<CaptainPolicyEntry>;
  deletePolicy(captainId: string, key: string): MaybePromise<boolean>;

  // Turns
  createTurn(input: CreateTurnInput): MaybePromise<CaptainTurnRecord>;
  getTurnByRequestId(inputRequestId: string): MaybePromise<CaptainTurnRecord | undefined>;
  getTurnBySourceTurnId(
    captainId: string,
    generation: number,
    sourceTurnId: string,
  ): MaybePromise<CaptainTurnRecord | undefined>;
  getLatestTurn(captainId: string, generation: number): MaybePromise<CaptainTurnRecord | undefined>;
  updateTurnState(id: string, state: CaptainTurnState): MaybePromise<CaptainTurnRecord | undefined>;

  // Routes & optimistic claiming
  createRoute(
    input: CreateRouteInput,
  ): MaybePromise<{ route: CaptainRouteRecord; created: boolean }>;
  getRoute(id: string): MaybePromise<CaptainRouteRecord | undefined>;
  getRouteByKey(
    captainId: string,
    generation: number,
    sourceTurnId: string,
    itemKey: string,
  ): MaybePromise<CaptainRouteRecord | undefined>;
  getRouteByRequestId(requestId: string): MaybePromise<CaptainRouteRecord | undefined>;
  listRoutes(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    states?: readonly CaptainRouteState[];
    limit?: number;
  }): MaybePromise<CaptainRouteRecord[]>;
  claimRoute(
    id: string,
    expectedVersion: number,
    patch: {
      state: 'claimed' | 'dispatching';
      requestId?: string;
      action?: CaptainRouteAction;
      targetMatterId?: string;
      targetSessionId?: string;
    },
  ): MaybePromise<CaptainRouteRecord | undefined>;
  updateRoute(id: string, patch: UpdateRouteInput): MaybePromise<CaptainRouteRecord | undefined>;

  // Choices & optimistic claiming
  createChoice(input: CreateChoiceInput): MaybePromise<CaptainChoiceRecord>;
  getChoice(id: string): MaybePromise<CaptainChoiceRecord | undefined>;
  getPendingChoiceByRouteId(routeId: string): MaybePromise<CaptainChoiceRecord | undefined>;
  listChoices(filter?: {
    captainId?: string;
    captainIds?: readonly string[];
    state?: CaptainChoiceState;
    limit?: number;
  }): MaybePromise<CaptainChoiceRecord[]>;
  claimChoice(
    id: string,
    captainId: string,
    optionId: string,
    expectedVersion: number,
  ): MaybePromise<CaptainChoiceRecord | undefined>;
  settleChoice(
    id: string,
    expectedVersion: number,
    state: 'resolved' | 'cancelled' | 'expired',
  ): MaybePromise<CaptainChoiceRecord | undefined>;

  // Inbox & optimistic reply claiming
  createInboxItem(
    input: CreateInboxItemInput,
  ): MaybePromise<{ item: CaptainInboxItem; created: boolean }>;
  upsertSelfInboxItem(input: UpsertSelfInboxItemInput): MaybePromise<UpsertSelfInboxItemResult>;
  getInboxItem(id: string): MaybePromise<CaptainInboxItem | undefined>;
  listInboxItems(filter?: ListInboxItemsFilter): MaybePromise<CaptainInboxItem[]>;
  countOpenActionableInboxBySession(filter: {
    captainId: string;
    ownerId: string;
  }): MaybePromise<OpenActionableInboxCountRow[]>;
  listOpenInboxBySession(sessionId: string): MaybePromise<CaptainInboxItem[]>;
  listOpenInboxByDelegation(delegationId: string): MaybePromise<CaptainInboxItem[]>;
  findInboxByReplyRequestId(
    captainId: string,
    replyRequestId: string,
    sessionId?: string,
  ): MaybePromise<CaptainInboxItem | undefined>;
  findRecentParentDecisionByPeerSource(
    input: FindRecentParentDecisionInput,
  ): MaybePromise<CaptainInboxItem | undefined>;
  supersedeOpenL1InboxBySessions(
    input: SupersedeOpenL1InboxInput,
  ): MaybePromise<CaptainInboxItem[]>;
  resolveInboxExternally(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: ResolveInboxExternallyPatch,
  ): MaybePromise<CaptainInboxItem | undefined>;
  backfillLegacyUntriagedInbox(
    options?: LegacyInboxBackfillOptions,
  ): MaybePromise<LegacyInboxBackfillResult>;
  claimInboxReply(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): MaybePromise<CaptainInboxItem | undefined>;
  releaseInboxReplyClaim(
    id: string,
    captainId: string,
    expectedVersion: number,
    replyRequestId: string,
  ): MaybePromise<CaptainInboxItem | undefined>;
  updateInboxState(
    id: string,
    captainId: string,
    expectedVersion: number,
    patch: UpdateInboxStatePatch,
  ): MaybePromise<CaptainInboxItem | undefined>;

  // Triage queue
  enqueueTriage(
    captainId: string,
    itemId: string,
    availableAt: string,
  ): MaybePromise<CaptainTriageQueueItem>;
  claimNextTriageBatch(
    captainId: string,
    nowIso: string,
    batchId: string,
    maxItems: number,
  ): MaybePromise<CaptainTriageQueueItem[]>;
  completeTriageBatch(
    batchId: string,
    state: Extract<CaptainTriageState, 'completed' | 'failed'>,
  ): MaybePromise<void>;
  listQueuedTriage(captainId?: string): MaybePromise<CaptainTriageQueueItem[]>;

  // Triage policy memory & digest archive (v2 symmetric)
  createTriagePolicy(
    input: CreateTriagePolicyInput,
  ): MaybePromise<{ policy: CaptainTriagePolicy; created: boolean }>;
  getTriagePolicy(id: string): MaybePromise<CaptainTriagePolicy | undefined>;
  listTriagePolicies(filter: {
    ownerSubject: string;
    captainId?: string;
    matterId?: string;
    includeGlobal?: boolean;
  }): MaybePromise<CaptainTriagePolicy[]>;
  deleteTriagePolicy(ownerSubject: string, id: string): MaybePromise<boolean>;
  createDigestEntry(
    input: CreateDigestEntryInput,
  ): MaybePromise<{ entry: CaptainDigestEntry; created: boolean }>;
  listDigestEntries(filter: ListDigestEntriesFilter): MaybePromise<CaptainDigestEntry[]>;
  countDigestEntries(
    filter: Omit<ListDigestEntriesFilter, 'limit' | 'before'>,
  ): MaybePromise<DigestArchiveStats>;
  markDigestEntriesSeen(ownerId: string, captainId?: string): MaybePromise<number>;

  // Event cursor & outbox
  getCursor(workspaceId: string, consumer: string): MaybePromise<CaptainCursorRecord | undefined>;
  saveCursor(
    workspaceId: string,
    consumer: string,
    epoch: string,
    cursor: number,
  ): MaybePromise<CaptainCursorRecord>;
  recordOutbox(input: {
    eventKey: string;
    ownerId: string;
    type: CaptainEventType;
    resourceId: string;
    revision: number;
    payload: Record<string, unknown>;
  }): MaybePromise<CaptainOutboxRecord>;
  markOutboxPublished(eventKey: string): MaybePromise<void>;
}
