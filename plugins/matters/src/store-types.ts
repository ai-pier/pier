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
  DelegationInput,
  DispatchMode,
  DispatchFacts,
  MatterExperimentalSettings,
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

export type MaybePromise<T> = T | Promise<T>;

export type MatterRow = {
  id: string;
  parent_id: string | null;
  title: string;
  summary: string;
  status: string;
  owner_id: string | null;
  scope_key: string | null;
  default_max_auto_rounds: number | string;
  auto_wake_supervisors: number | boolean;
  default_permission_mode: string | null;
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
  work_state: MatterSessionBinding['workState'];
  last_digest: string | null;
  last_reply_at: string | null;
  last_reply_preview: string | null;
  indexed_session_updated_at: string | null;
  indexed_at: string | null;
  indexed_by: string | null;
  introduced_signature: string | null;
  introduced_request_id: string | null;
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
  status: string;
  auto_rounds: number | string;
  max_auto_rounds: number | string;
  last_child_activity: string | null;
  last_summary: string | null;
  escalation_json: string | null;
  escalation_revision?: number | string;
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
  callback_revision: number | string;
  callback_json: string | null;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
};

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
  parentId?: string | null;
  summary: string;
  roots: Pick<MatterProjectRoot, 'rootKey' | 'displayPath'>[];
}
export interface MatterRootBinding {
  matter: Matter;
  addedByRequestId?: string;
  createdByIntake: boolean;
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
  getSessionIntake(sessionId: string): MaybePromise<MatterIntakeRecord | undefined>;
  listActiveIntakes(): MaybePromise<MatterIntakeRecord[]>;
  removeEmptyIntake(requestId: string, updatedAt: string): MaybePromise<void>;
  listPendingIntakes(): MaybePromise<MatterIntakeRecord[]>;
  listPendingWakeupIntakes(): MaybePromise<MatterIntakeRecord[]>;
  startIntake(requestId: string, cwd: string): MaybePromise<MatterIntakeRecord>;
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
  init?(): MaybePromise<void>;
  close(): MaybePromise<void>;
  getExperimentalSettings(): MaybePromise<MatterExperimentalSettings>;
  updateExperimentalSettings(
    patch: Partial<MatterExperimentalSettings>,
  ): MaybePromise<MatterExperimentalSettings>;
  listDelegationInputs(id: string): MaybePromise<DelegationInput[]>;
  upsertDelegationInput(id: string, input: DelegationInput): MaybePromise<void>;
  clearDelegationInputs(id: string): MaybePromise<void>;
  listMatters(options?: {
    parentId?: string | null;
    includeArchived?: boolean;
  }): MaybePromise<Matter[]>;
  getMatter(id: string): MaybePromise<Matter | undefined>;
  requireMatter(id: string): MaybePromise<Matter>;
  ancestorChain(matterId: string): MaybePromise<Matter[]>;
  subtreeIds(matterId: string): MaybePromise<Set<string>>;
  createMatter(input: CreateMatterInput): MaybePromise<Matter>;
  updateMatter(id: string, input: UpdateMatterInput): MaybePromise<Matter>;
  deleteMatter(id: string): MaybePromise<boolean>;
  getBinding(sessionId: string): MaybePromise<MatterSessionBinding | undefined>;
  listBindings(matterId?: string): MaybePromise<MatterSessionBinding[]>;
  assignSession(
    matterId: string,
    input: AssignMatterSessionInput,
  ): MaybePromise<MatterSessionBinding>;
  updateSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
  ): MaybePromise<MatterSessionBinding>;
  recordSessionDigest(sessionId: string, digest: string): MaybePromise<void>;
  recordSessionReply(sessionId: string, replyAt: string, preview: string): MaybePromise<boolean>;
  getIntroductionState(sessionId: string): MaybePromise<{ signature?: string; requestId?: string }>;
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
