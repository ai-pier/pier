import type { ChildRound } from './child-round.ts';
import type { CallbackBatch, CallbackReleases, CallbackSignal } from './callback-state.ts';
import type {
  StoreHandoverCoordinatorInput,
  StoreHandoverCoordinatorResult,
} from './handover-types.ts';
import type {
  AssignMatterSessionInput,
  CreateDelegationInput,
  CreateMatterInput,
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
  UpsertMatterMemoryInput,
} from './model.ts';

export type MaybePromise<T> = T | Promise<T>;

export type MatterRow = {
  id: string;
  parent_id: string | null;
  title: string;
  summary: string;
  status: string;
  owner_id: string | null;
  scope_key: string | null;
  source_group_key?: string | null;
  default_max_auto_rounds: number | string;
  auto_wake_supervisors: number | boolean;
  default_permission_mode: string | null;
  callback_batch_window_ms?: number | string | null;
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

export type DelegationRow = {
  id: string;
  matter_id: string;
  supervisor_session_id: string;
  child_session_id: string;
  goal: string;
  acceptance_criteria: string | null;
  status: string;
  auto_rounds: number | string;
  max_auto_rounds: number | string;
  last_child_activity: string | null;
  last_summary: string | null;
  receipt_json?: string | null;
  escalation_json: string | null;
  escalation_revision?: number | string;
  escalation_claim_request_id?: string | null;
  pending_callback: number | boolean;
  pending_since?: string | null;
  callback_revision: number | string;
  callback_json: string | null;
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
}

export interface DelegationTransitionPatch {
  expected?: MatterDelegation;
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
  upsert(matterId: string, input: UpsertMatterMemoryInput): MaybePromise<MatterMemoryEntry>;
  remove(matterId: string, key: string): MaybePromise<boolean>;
  countByMatter(): MaybePromise<Record<string, number>>;
}

export interface MattersStoreLike {
  readonly callbackReleases: CallbackReleases;
  readonly memory: MatterMemoryStoreLike;
  readonly revision: number;
  init?(): MaybePromise<void>;
  close(): MaybePromise<void>;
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
  upsertContextPack(matterId: string, role: string, content: string): MaybePromise<Matter>;
  deleteContextPack(
    matterId: string,
    role: string,
  ): MaybePromise<{ matter: Matter; deleted: boolean }>;
  deleteMatter(id: string): MaybePromise<boolean>;
  getBinding(sessionId: string): MaybePromise<MatterSessionBinding | undefined>;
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
    options?: { cancelDelegations?: boolean },
  ): MaybePromise<{
    unbound: boolean;
    matterId?: string;
    cancelledDelegations: MatterDelegation[];
  }>;
  unassignSession(
    sessionId: string,
    options?: { cancelDelegations?: boolean },
  ): MaybePromise<boolean>;
  effectiveMemory(matterId: string): MaybePromise<EffectiveMatterMemory>;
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
  createDelegation(input: CreateDelegationInput): MaybePromise<MatterDelegation>;
  updateDelegation(id: string, input: UpdateDelegationInput): MaybePromise<MatterDelegation>;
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
    },
  ): MaybePromise<{ delegation: MatterDelegation; settled: boolean }>;
  deleteDelegation(id: string): MaybePromise<boolean>;
  workspaceSnapshot(): MaybePromise<MatterWorkspaceSnapshot>;
}
