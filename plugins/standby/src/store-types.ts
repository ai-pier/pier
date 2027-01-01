import type {
  StandbyDuty,
  StandbyDutyStatus,
  StandbyEventRecord,
  StandbyPendingAction,
  StandbyPolicy,
  StandbyPolicyPutInput,
  StandbyRoleScope,
  StandbyWorkerDuty,
} from './model.ts';

export interface ListDutiesFilter {
  statuses?: readonly StandbyDutyStatus[];
  sessionId?: string;
  matterId?: string;
  limit?: number;
}

export interface ListSwitchingDutiesOptions {
  limit?: number;
  afterId?: string;
}

export interface WorkerStandbyExpected {
  /** Expect no active worker standby row (null). */
  absent?: boolean;
  dutyId?: string;
  status?: StandbyWorkerDuty['status'];
  revision?: number;
}

export interface CompareAndSetWorkerStandbyResult {
  updated: boolean;
  current: StandbyWorkerDuty | null;
}

export interface UpdateDutyPatch {
  standbySessionId?: string;
  standbyChannelKey?: string;
  standbyLabel?: string;
  standbyAgent?: string;
  standbyProvider?: string;
  standbyModel?: string | null;
  standbyEffort?: string | null;
  roleScope?: StandbyRoleScope | null;
  groupId?: string | null;
  status?: StandbyDutyStatus;
  switchedAt?: string;
  recoveredAt?: string | null;
  returnedAt?: string | null;
  lastReason?: string | null;
  dismissedReturnAt?: string | null;
  pendingRequestId?: string | null;
  pendingAction?: StandbyPendingAction | null;
  pendingFromSessionId?: string | null;
  pendingTargetChannelKey?: string | null;
  pendingTargetLabel?: string | null;
  pendingTargetAgent?: string | null;
  pendingTargetProvider?: string | null;
  pendingTargetModel?: string | null;
  pendingTargetEffort?: string | null;
  pendingReason?: string | null;
  pendingPreviousStatus?: 'on_duty' | 'origin_recovered' | null;
  nextRecoveryCheckAt?: string | null;
  updatedAt: string;
}

export interface ClaimDutySwitchPatch {
  pendingRequestId: string;
  pendingAction: StandbyPendingAction;
  pendingFromSessionId: string;
  pendingTargetChannelKey: string;
  pendingTargetLabel: string;
  pendingTargetAgent: string;
  pendingTargetProvider: string;
  pendingTargetModel?: string | null;
  pendingTargetEffort?: string | null;
  pendingReason?: string | null;
  updatedAt: string;
}

export interface UpdateDutyExpected {
  status?: StandbyDutyStatus;
  standbySessionId?: string;
  updatedAt?: string;
}

export interface UpdateDutyOptions {
  readonly deleteRedirectSessionIds?: readonly string[];
}

export interface StandaloneRedirectWrite {
  fromSessionId: string;
  toSessionId: string;
  rootSessionId: string;
  updatedAt: string;
}

export interface StandbyStoreLike {
  getPolicy(): StandbyPolicy | Promise<StandbyPolicy>;
  updatePolicy(
    patch: StandbyPolicyPutInput,
    nowIso: string,
  ): StandbyPolicy | Promise<StandbyPolicy>;
  getDuty(id: string): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  getActiveDutyBySession(
    sessionId: string,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  getActiveDutyByMatter(
    matterId: string,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  listActiveGroupDuties(): StandbyDuty[] | Promise<StandbyDuty[]>;
  listPendingRecoveryDuties(): StandbyDuty[] | Promise<StandbyDuty[]>;
  listSwitchingDuties(options?: ListSwitchingDutiesOptions): StandbyDuty[] | Promise<StandbyDuty[]>;
  getLatestStandaloneRedirect(
    fromSessionId: string,
  ):
    | { targetSessionId: string; reason: string }
    | undefined
    | Promise<{ targetSessionId: string; reason: string } | undefined>;
  upsertStandaloneRedirect(input: StandaloneRedirectWrite): void | Promise<void>;
  deleteRedirectsForSessions(sessionIds: readonly string[]): number | Promise<number>;
  listDuties(filter?: ListDutiesFilter): StandbyDuty[] | Promise<StandbyDuty[]>;
  createDuty(duty: StandbyDuty): StandbyDuty | Promise<StandbyDuty>;
  claimDutyForSwitch(
    id: string,
    patch: ClaimDutySwitchPatch,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  completeDutySwitch(
    id: string,
    patch: UpdateDutyPatch,
    redirect?: StandaloneRedirectWrite,
    options?: UpdateDutyOptions,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  updateDuty(
    id: string,
    patch: UpdateDutyPatch,
    expected?: UpdateDutyExpected,
    options?: UpdateDutyOptions,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  deleteDuty(id: string): boolean | Promise<boolean>;
  appendEvent(
    event: StandbyEventRecord,
    maxEvents?: number,
  ): StandbyEventRecord | Promise<StandbyEventRecord>;
  listEvents(limit?: number): StandbyEventRecord[] | Promise<StandbyEventRecord[]>;
  getWorkerStandby(): StandbyWorkerDuty | null | Promise<StandbyWorkerDuty | null>;
  setWorkerStandby(
    state: StandbyWorkerDuty | null,
    nowIso: string,
  ): StandbyWorkerDuty | null | Promise<StandbyWorkerDuty | null>;
  compareAndSetWorkerStandby(
    state: StandbyWorkerDuty | null,
    nowIso: string,
    expected: WorkerStandbyExpected,
  ): CompareAndSetWorkerStandbyResult | Promise<CompareAndSetWorkerStandbyResult>;
  close(): void | Promise<void>;
}
