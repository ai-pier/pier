import type { PresetWrite, PresetLibrary } from './preset-store.ts';
import type { ChildRound } from './child-round.ts';
import type { MatterEventCursor } from './store-event-cursor.ts';
import type { DelegationStallWatchdogState } from './stall-watchdog.ts';
import type {
  CallbackBatch,
  CallbackReleases,
  CallbackSignal,
  DelegationCloseReason,
  DelegationRearmMeta,
} from './callback-state.ts';
import type { AtomicUndoDeleteGuard, AtomicUndoDeleteResult } from './store-undo-delete.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type {
  ClaimDirectoryCallInput,
  ClaimDirectoryCallResult,
  CreateExternalCoordinatorInput,
  DirectoryCallAudit,
  DirectoryCallClaim,
  ExternalCoordinatorEntry,
  ListDirectoryCallsFilter,
  ListExternalCoordinatorsFilter,
  RecordDirectoryCallInput,
  UpdateExternalCoordinatorInput,
} from './directory-model.ts';
import type {
  GlobalMemoryEntry,
  GlobalMemorySyncState,
  ListGlobalMemoriesFilter,
  UpsertGlobalMemoryInput,
} from './global-memory-model.ts';
import type {
  AssignMatterSessionInput,
  CreateDelegationInput,
  CreateMatterInput,
  DelegationInput,
  DispatchMode,
  DispatchFacts,
  MatterSettings,
  MatterProjectRoot,
  MatterIntakeRecord,
  DelegationStatus,
  EffectiveMatterMemory,
  IssueMatterGrantInput,
  IssuedMatterGrant,
  Matter,
  MatterDelegation,
  MatterEscalation,
  MatterGrantSummary,
  MatterMemoryEntry,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
  UpdateDelegationInput,
  UpdateMatterInput,
  UpdateMatterSessionIndexInput,
  CreateMatterMemoryInput,
  UpsertMatterMemoryInput,
} from './model.ts';

export interface ProgressSource {
  matterId: string;
  parentId: string | null;
  revision: string;
  factsRevision: string;
  memoryVersions: Record<string, string>;
  coordinators: { sessionId: string; turnId?: string }[];
  verifiedAt?: string;
  pending?: string;
  summary: string;
}

export interface ProgressCheckpoint {
  requestId: string;
  fromSessionId: string;
  checkedAt: string;
  sources: ProgressSource[];
}

export interface ProgressCommit {
  matterId: string;
  previousUpdatedAt?: string;
  memory: UpsertMatterMemoryInput;
  checkpoint: ProgressCheckpoint;
}

export type MaybePromise<T> = T | Promise<T>;

export type MatterRow = {
  id: string;
  parent_id: string | null;
  title: string;
  summary: string;
  status: string;
  sort_order?: number | string | null;
  owner_id: string | null;
  scope_key: string | null;
  source_group_key?: string | null;
  default_max_auto_rounds: number | string;
  auto_wake_supervisors: number | boolean;
  default_permission_mode: string | null;
  callback_batch_window_ms?: number | string | null;
  default_stall_timeout_ms?: number | string | null;
  stall_escalation_alerts?: number | string | null;
  context_packs_json?: string | null;
  created_at: string;
  updated_at: string;
};

export type MatterGrantRow = {
  id: string;
  matter_id: string;
  mode: string;
  subject: string | null;
  issued_by: string | null;
  expires: number | string;
  created_at: string;
};

export type BindingRow = {
  focused?: boolean | number;
  session_id: string;
  matter_id: string;
  role: string;
  context_mode: string;
  summary: string | null;
  tags_json: string | null;
  receipt_json?: string | null;
  work_state: MatterSessionBinding['workState'];
  last_digest: string | null;
  last_reply_at: string | null;
  last_reply_preview: string | null;
  indexed_session_updated_at: string | null;
  indexed_at: string | null;
  indexed_by: string | null;
  introduced_signature: string | null;
  introduced_request_id: string | null;
  pending_hint_addon?: string | null;
  handed_over_to?: string | null;
  joined_at: string;
  updated_at: string;
};

export type MemoryRow = {
  id: string;
  matter_id: string;
  key: string;
  title: string;
  content: string;
  updated_by: string | null;
  updated_at: string;
};

// The public delegation endpoint cannot supply filesystem ownership facts.
export interface StoredDelegationInput extends CreateDelegationInput, Partial<DispatchFacts> {
  cwd?: string;
  deviceId?: string;
}

export type DelegationRow = {
  id: string;
  matter_id: string;
  supervisor_session_id: string;
  child_session_id: string;
  goal: string;
  acceptance_criteria: string | null;
  done_when_json?: string | null;
  stall_timeout_ms?: number | string | null;
  stall_watchdog_json?: string | null;
  status: string;
  auto_rounds: number | string;
  max_auto_rounds: number | string;
  last_child_activity: string | null;
  last_summary: string | null;
  receipt_json?: string | null;
  escalation_json: string | null;
  escalation_revision?: number | string;
  escalation_alerted_revision?: number | string | null;
  escalation_alert_state?: string | null;
  escalation_alert_request_id?: string | null;
  escalation_claim_request_id?: string | null;
  pending_callback: number | boolean;
  input_rev: number | string;
  dispatch_mode: DispatchMode;
  cwd: string | null;
  device_id: string | null;
  target_delegation_id: string | null;
  worktree_managed: number | boolean;
  worktree_path: string | null;
  worktree_branch: string | null;
  worktree_repo_root: string | null;
  worktree_base_branch: string | null;
  worktree_base_commit: string | null;
  pending_since?: string | null;
  callback_revision: number | string;
  callback_json: string | null;
  close_reason?: string | null;
  rearm_meta_json?: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

export type HabitLearningRow = {
  matter_id: string;
  operation_id: string;
  session_id: string | null;
  status: string;
  error_message: string | null;
  started_at: string;
  updated_at: string;
};

export type MatterHabitLearningStatus = 'starting' | 'running' | 'completed' | 'failed';

export interface MatterHabitLearningRecord {
  matterId: string;
  operationId: string;
  sessionId?: string;
  status: MatterHabitLearningStatus;
  errorMessage?: string;
  startedAt: string;
  updatedAt: string;
}

export interface SourceGroupScope {
  ownerId?: string | null;
  scopeKey?: string | null;
}

export interface AtomicAssignSessionResult {
  status: 'assigned' | 'already_in_target' | 'skipped_conflict';
  binding?: MatterSessionBinding;
  currentMatterId?: string;
}

export interface MatterDelegationFilter {
  matterId?: string;
  supervisorSessionId?: string;
  childSessionId?: string;
  statuses?: readonly DelegationStatus[];
  onlyOpen?: boolean;
  onlyPendingCallbacks?: boolean;
  onlyCallbacks?: boolean;
  onlyDispatching?: boolean;
}

export interface DelegationTransitionPatch {
  expected?: MatterDelegation;
  input?: DelegationInput;
  bumpInputRev?: boolean;
  consumedInputs?: string[];
  clearInputs?: boolean;
  clearSettledInputs?: boolean;
  clearUnknown?: boolean;
  observation?: CallbackSignal;
  child?: ChildRound;
  progressOnly?: boolean;
  status?: DelegationStatus;
  autoRounds?: number;
  lastChildActivity?: MatterDelegation['lastChildActivity'];
  lastSummary?: string;
  escalation?: MatterEscalation | null;
  bumpEscalationRevision?: boolean;
  pendingCallback?: boolean;
  closeReason?: DelegationCloseReason;
  rearmRequestId?: string;
  rearmMeta?: DelegationRearmMeta | null;
  completedAt?: string | null;
  restoreMemberWorkState?: MatterSessionBinding['workState'];
  requireCoordinatorSupervisor?: boolean;
  rejectIfHandledRequestId?: string;
  recordHandledRequestIds?: readonly string[];
  stallWatchdog?: DelegationStallWatchdogState | null;
}

export type EscalationClaimResult =
  | {
      kind: 'already_resolved';
      alreadyResolved: true;
      delegation: MatterDelegation;
      optionText: string;
    }
  | {
      kind: 'claimed';
      alreadyResolved: false;
      delegation: MatterDelegation;
      optionText: string;
    }
  | {
      kind: 'existing_claim';
      alreadyResolved: false;
      delegation: MatterDelegation;
      claim: {
        requestId: string;
        target: 'child' | 'supervisor';
        optionIndex?: number;
        customText?: string;
        optionText: string;
      };
    };

export interface MatterMemoryStoreLike {
  list(matterId: string): MaybePromise<MatterMemoryEntry[]>;
  create?(matterId: string, input: CreateMatterMemoryInput): MaybePromise<MatterMemoryEntry>;
  upsert(matterId: string, input: UpsertMatterMemoryInput): MaybePromise<MatterMemoryEntry>;
  remove(matterId: string, key: string): MaybePromise<boolean>;
  countByMatter(): MaybePromise<Record<string, number>>;
}

export interface IntakePlacement {
  reuse?: boolean;
  parentId?: string | null;
  summary: string;
  roots: Pick<MatterProjectRoot, 'rootKey' | 'displayPath'>[];
}
export interface MatterRootBinding {
  matter: Matter;
  addedByRequestId?: string;
  createdByIntake: boolean;
}
export interface SessionSettlementInputs {
  matters: Matter[];
  bindings: MatterSessionBinding[];
  delegations: MatterDelegation[];
}

export interface MattersStoreLike {
  listIntakeMembers(matterId: string): MaybePromise<MatterSessionBinding[]>;
  listProjectRoots(matterId: string): MaybePromise<MatterProjectRoot[]>;
  addProjectRoot(
    matterId: string,
    rootKey: string,
    displayPath: string,
    addedByRequestId?: string,
  ): MaybePromise<MatterProjectRoot>;
  removeProjectRoot(matterId: string, rootKey: string): MaybePromise<boolean>;
  listRootBindingsByRootKey(rootKey: string): MaybePromise<MatterRootBinding[]>;
  getIntake(requestId: string): MaybePromise<MatterIntakeRecord | undefined>;
  getCoordinator(
    ref: string,
  ): MaybePromise<import('./store-intake.ts').CoordinatorState | undefined>;
  putCoordinator(state: import('./store-intake.ts').CoordinatorState): MaybePromise<void>;
  unboundCoordinators(): MaybePromise<import('./store-intake.ts').CoordinatorState[]>;
  claimedCoordinators(): MaybePromise<import('./store-intake.ts').CoordinatorState[]>;
  sessionBindings(sessionId: string): MaybePromise<MatterSessionBinding[]>;
  sessionIntakes(sessionId: string, pendingOnly?: boolean): MaybePromise<MatterIntakeRecord[]>;
  getSessionIntake(sessionId: string): MaybePromise<MatterIntakeRecord | undefined>;
  listActiveIntakes(): MaybePromise<MatterIntakeRecord[]>;
  removeEmptyIntake(requestId: string, updatedAt: string): MaybePromise<void>;
  listPendingIntakes(): MaybePromise<MatterIntakeRecord[]>;
  listPendingWakeupIntakes(): MaybePromise<MatterIntakeRecord[]>;
  startIntake(
    requestId: string,
    cwd: string,
    initialRoleVersion?: string,
  ): MaybePromise<MatterIntakeRecord>;
  saveIntake(
    record: MatterIntakeRecord,
    placement?: IntakePlacement,
  ): MaybePromise<MatterIntakeRecord>;
  markIntakeManualOverride(sessionId: string): MaybePromise<void>;
  canUndoIntake(record: MatterIntakeRecord): MaybePromise<boolean>;
  undoIntake(record: MatterIntakeRecord): MaybePromise<MatterIntakeRecord>;
  readonly callbackReleases: CallbackReleases;
  readonly memory: MatterMemoryStoreLike;
  readonly revision: number;
  readonly coordinatorRevision: number;
  init?(): MaybePromise<void>;
  close(): MaybePromise<void>;
  getSettings(): MaybePromise<MatterSettings>;
  getPresetLibrary(): MaybePromise<PresetLibrary>;
  updateSettings(patch: Partial<MatterSettings>, write?: PresetWrite): MaybePromise<MatterSettings>;
  getEventCursor?(): MaybePromise<MatterEventCursor | undefined>;
  saveEventCursor?(cursor: MatterEventCursor): MaybePromise<void>;
  listDelegationInputs(id: string): MaybePromise<DelegationInput[]>;
  upsertDelegationInput(id: string, input: DelegationInput): MaybePromise<void>;
  clearDelegationInputs(id: string): MaybePromise<void>;
  hasHandledDelegationRequest(delegationId: string, requestId: string): MaybePromise<boolean>;
  listMatters(options?: {
    parentId?: string | null;
    includeArchived?: boolean;
  }): MaybePromise<Matter[]>;
  getMatter(id: string): MaybePromise<Matter | undefined>;
  findMatterBySourceGroupKey(
    sourceGroupKey: string,
    scope?: SourceGroupScope,
  ): MaybePromise<Matter | undefined>;
  findOrCreateMatterBySourceGroup(
    input: CreateMatterInput & { sourceGroupKey: string },
  ): MaybePromise<{ matter: Matter; created: boolean }>;
  requireMatter(id: string): MaybePromise<Matter>;
  ancestorChain(matterId: string): MaybePromise<Matter[]>;
  subtreeIds(matterId: string): MaybePromise<Set<string>>;
  createMatter(input: CreateMatterInput): MaybePromise<Matter>;
  updateMatter(id: string, input: UpdateMatterInput): MaybePromise<Matter>;
  reorderMatters(matterIds: readonly string[]): MaybePromise<Matter[]>;
  upsertContextPack(matterId: string, role: string, content: string): MaybePromise<Matter>;
  deleteContextPack(
    matterId: string,
    role: string,
  ): MaybePromise<{ matter: Matter; deleted: boolean }>;
  deleteMatter(id: string): MaybePromise<boolean>;
  deleteMatterIfUnused(
    id: string,
    guard: AtomicUndoDeleteGuard,
  ): MaybePromise<AtomicUndoDeleteResult>;
  getBinding(sessionId: string, matterId?: string): MaybePromise<MatterSessionBinding | undefined>;
  listBindings(matterId?: string): MaybePromise<MatterSessionBinding[]>;
  assignSession(
    matterId: string,
    input: AssignMatterSessionInput,
  ): MaybePromise<MatterSessionBinding>;
  assignSessionIfEligible(
    matterId: string,
    input: AssignMatterSessionInput & {
      reassign?: boolean;
      expectedPreviousMatterId?: string;
    },
  ): MaybePromise<AtomicAssignSessionResult>;
  getHabitLearningState(matterId: string): MaybePromise<MatterHabitLearningRecord | undefined>;
  findHabitLearningBySessionId(
    sessionId: string,
  ): MaybePromise<MatterHabitLearningRecord | undefined>;
  claimHabitLearning(
    matterId: string,
    input: { operationId: string; nowIso: string; staleStartingMs: number },
  ): MaybePromise<
    | { acquired: true; record: MatterHabitLearningRecord }
    | { acquired: false; existing: MatterHabitLearningRecord }
  >;
  markHabitLearningRunning(
    matterId: string,
    operationId: string,
    sessionId: string,
    nowIso: string,
  ): MaybePromise<boolean>;
  settleHabitLearning(
    matterId: string,
    operationId: string,
    status: 'completed' | 'failed',
    nowIso: string,
    errorMessage?: string,
    expectedStatus?: 'starting' | 'running',
  ): MaybePromise<boolean>;
  updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): MaybePromise<MatterSessionBinding>;
  recordSessionDigest(sessionId: string, digest: string): MaybePromise<void>;
  recordSessionReply(sessionId: string, replyAt: string, preview: string): MaybePromise<boolean>;
  getIntroductionState(sessionId: string): MaybePromise<{
    signature?: string;
    requestId?: string;
    pendingHintAddon?: string;
  }>;
  markSessionIntroduced(
    sessionId: string,
    signature: string,
    requestId: string,
  ): MaybePromise<void>;
  issueMatterGrant(
    matterId: string,
    input?: IssueMatterGrantInput & { issuedBy?: string },
  ): MaybePromise<IssuedMatterGrant>;
  resolveMatterGrant(token: string): MaybePromise<MatterGrantSummary | undefined>;
  listMatterGrants(matterId: string): MaybePromise<MatterGrantSummary[]>;
  revokeMatterGrant(matterId: string, grantId: string): MaybePromise<boolean>;
  unassignSessionWithDetails(
    sessionId: string,
    options?: { cancelDelegations?: boolean; matterId?: string },
  ): MaybePromise<{
    unbound: boolean;
    matterId?: string;
    cancelledDelegations: MatterDelegation[];
  }>;
  unassignSession(
    sessionId: string,
    options?: { cancelDelegations?: boolean; matterId?: string },
  ): MaybePromise<boolean>;
  progressCheckpoint(matterId: string): MaybePromise<ProgressCheckpoint | undefined>;
  commitProgress(commit: ProgressCommit): MaybePromise<void>;
  effectiveMemory(matterId: string): MaybePromise<EffectiveMatterMemory>;
  createMemory(matterId: string, input: CreateMatterMemoryInput): MaybePromise<MatterMemoryEntry>;
  upsertMemory(matterId: string, input: UpsertMatterMemoryInput): MaybePromise<MatterMemoryEntry>;
  removeMemory(matterId: string, key: string): MaybePromise<boolean>;
  listDelegations(filter?: MatterDelegationFilter): MaybePromise<MatterDelegation[]>;
  getDelegation(id: string): MaybePromise<MatterDelegation | undefined>;
  requireDelegation(id: string): MaybePromise<MatterDelegation>;
  wouldCreateDelegationCycle(
    supervisorSessionId: string,
    childSessionId: string,
    ignoreDelegationId?: string,
  ): MaybePromise<boolean>;
  hasOpenChildDelegations(supervisorSessionId: string): MaybePromise<boolean>;
  markWorktreeCleaned(id: string): MaybePromise<void>;
  createDelegation(input: StoredDelegationInput): MaybePromise<MatterDelegation>;
  updateDelegation(
    id: string,
    input: UpdateDelegationInput,
    unknownClaim?: MatterDelegation['pendingEscalationClaim'],
  ): MaybePromise<MatterDelegation>;
  /**
   * Atomically rebind open delegations from a predecessor session to its
   * fork/runtime-switch successor. Closed/cancelled rows keep provenance.
   * Conditional updates make repeated sync+replay calls idempotent.
   */
  reassignSessionLineage(
    oldSessionId: string,
    newSessionId: string,
  ): MaybePromise<{ supervisorDelegations: number; childDelegations: number }>;
  handoverCoordinator(
    matterId: string,
    input: StoreHandoverCoordinatorInput,
  ): MaybePromise<StoreHandoverCoordinatorResult>;
  claimCallbacks(batch: CallbackBatch): MaybePromise<MatterDelegation[]>;
  transitionDelegation(
    id: string,
    patch: DelegationTransitionPatch,
  ): MaybePromise<MatterDelegation | undefined>;
  claimEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      optionIndex?: number;
      customText?: string;
      target: 'child' | 'supervisor';
      requestId: string;
    },
  ): MaybePromise<EscalationClaimResult>;
  releaseEscalationClaim(
    id: string,
    escalationRevision: number,
    requestId: string,
    target: 'child' | 'supervisor',
    decision: { optionIndex?: number; customText?: string },
  ): MaybePromise<void>;
  completeEscalationResolution(
    id: string,
    input: {
      escalationRevision: number;
      requestId: string;
      target: 'child' | 'supervisor';
      optionIndex?: number;
      customText?: string;
      optionText: string;
      childInput?: DelegationInput;
    },
  ): MaybePromise<{ delegation: MatterDelegation; settled: boolean }>;
  claimDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    requestId?: string,
  ): MaybePromise<import('./store-escalation-alerts.ts').EscalationAlertClaimResult>;
  markDelegationEscalationAlertDelivered(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): MaybePromise<boolean>;
  markDelegationEscalationAlertFailed(
    id: string,
    escalationRevision: number,
    requestId: string,
  ): MaybePromise<boolean>;
  releaseDelegationEscalationAlert(
    id: string,
    escalationRevision: number,
    previousRevision: number | null,
    requestId?: string,
  ): MaybePromise<void>;
  listUnalertedSystemEscalations(): MaybePromise<MatterDelegation[]>;
  listClaimedEscalationAlerts(): MaybePromise<MatterDelegation[]>;
  deleteDelegation(id: string): MaybePromise<boolean>;
  listExternalCoordinators(
    filter?: ListExternalCoordinatorsFilter,
  ): MaybePromise<ExternalCoordinatorEntry[]>;
  getExternalCoordinator(id: string): MaybePromise<ExternalCoordinatorEntry | undefined>;
  createExternalCoordinator(
    input: CreateExternalCoordinatorInput,
  ): MaybePromise<ExternalCoordinatorEntry>;
  updateExternalCoordinator(
    id: string,
    input: UpdateExternalCoordinatorInput,
  ): MaybePromise<ExternalCoordinatorEntry>;
  deleteExternalCoordinator(id: string): MaybePromise<boolean>;
  recordDirectoryCall(input: RecordDirectoryCallInput): MaybePromise<DirectoryCallAudit>;
  recordDirectoryCallAndSettleClaim(
    input: RecordDirectoryCallInput,
  ): MaybePromise<DirectoryCallAudit>;
  getDirectoryCallByRequestId(requestId: string): MaybePromise<DirectoryCallAudit | undefined>;
  claimDirectoryCall(input: ClaimDirectoryCallInput): MaybePromise<ClaimDirectoryCallResult>;
  getDirectoryCallClaim(requestId: string): MaybePromise<DirectoryCallClaim | undefined>;
  takeoverDirectoryCallClaim(input: {
    requestId: string;
    expectedOwnerInstanceId: string;
    expectedUpdatedAt: string;
    newOwnerInstanceId: string;
  }): MaybePromise<DirectoryCallClaim | undefined>;
  updateDirectoryCallClaimProgress(input: {
    requestId: string;
    ownerInstanceId: string;
    state: 'dispatching' | 'delivered';
    relayRound?: number;
    dispatchedPayloadJson?: string;
  }): MaybePromise<void>;
  releaseDirectoryCallClaim(requestId: string, ownerInstanceId?: string): MaybePromise<void>;
  listDirectoryCalls(filter?: ListDirectoryCallsFilter): MaybePromise<DirectoryCallAudit[]>;
  countRecentPairSentCalls(
    sessionA: string,
    sessionB: string,
    sinceIso: string,
  ): MaybePromise<number>;
  getGlobalMemoryRevision(): MaybePromise<number>;
  listGlobalMemories(filter?: ListGlobalMemoriesFilter): MaybePromise<GlobalMemoryEntry[]>;
  getGlobalMemory(
    key: string,
    options?: { includeDeleted?: boolean },
  ): MaybePromise<GlobalMemoryEntry | undefined>;
  upsertGlobalMemory(input: UpsertGlobalMemoryInput): MaybePromise<GlobalMemoryEntry>;
  deleteGlobalMemory(
    key: string,
    updatedBy?: string,
  ): MaybePromise<{ deleted: boolean; entry?: GlobalMemoryEntry }>;
  listGlobalMemoryChangesSince(
    sinceRevision: number,
    maxRevision?: number,
  ): MaybePromise<GlobalMemoryEntry[]>;
  getSessionGlobalMemorySync(sessionId: string): MaybePromise<GlobalMemorySyncState | undefined>;
  listSessionGlobalMemorySync(): MaybePromise<GlobalMemorySyncState[]>;
  markSessionGlobalMemorySeen(
    sessionId: string,
    seenRevision: number,
    requestId?: string,
    previousRevision?: number,
  ): MaybePromise<GlobalMemorySyncState>;
  workspaceSnapshot(): MaybePromise<MatterWorkspaceSnapshot>;
  compactWorkspaceSnapshot?(): MaybePromise<MatterWorkspaceSnapshot>;
  readTopologySnapshot?(): MaybePromise<import('./store-topology.ts').MatterTopologySnapshot>;
  getBootstrapOperation?(
    requestId: string,
  ): MaybePromise<import('./store-bootstrap-ops.ts').BootstrapOperationRecord | undefined>;
  upsertBootstrapOperation?(input: {
    requestId: string;
    matterId: string;
    coordinatorSessionId?: string;
    worktree?: import('./worktree.ts').WorktreeInfo;
  }): MaybePromise<import('./store-bootstrap-ops.ts').BootstrapOperationRecord>;
  recordPendingSessionGroupSync?(input: {
    operationId: string;
    matterId: string;
    matterTitle: string;
    demotedSessionIds: readonly string[];
    toSessionId: string;
    reason: string;
  }): MaybePromise<import('./store-session-group-sync.ts').MatterSessionGroupPendingSync>;
  listPendingSessionGroupSyncs?(): MaybePromise<
    import('./store-session-group-sync.ts').MatterSessionGroupPendingSync[]
  >;
  markSessionGroupSyncCompleted?(operationId: string): MaybePromise<void>;
  /**
   * Targeted O(k) read of focused bindings, active matters, and child delegations for a specific
   * candidate session set (used by attention filtering to avoid full workspace scans).
   */
  loadSettlementInputsForSessions(
    sessionIds: readonly string[],
  ): MaybePromise<SessionSettlementInputs>;
}
