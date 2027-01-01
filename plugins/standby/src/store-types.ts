import type {
  StandbyDuty,
  StandbyDutyStatus,
  StandbyEventRecord,
  StandbyPolicy,
  StandbyPolicyPutInput,
} from './model.ts';

export interface ListDutiesFilter {
  statuses?: readonly StandbyDutyStatus[];
  sessionId?: string;
  matterId?: string;
  limit?: number;
}

export interface UpdateDutyPatch {
  standbySessionId?: string;
  standbyChannelKey?: string;
  standbyLabel?: string;
  standbyAgent?: string;
  standbyProvider?: string;
  standbyModel?: string | null;
  standbyEffort?: string | null;
  status?: StandbyDutyStatus;
  switchedAt?: string;
  recoveredAt?: string | null;
  returnedAt?: string | null;
  lastReason?: string | null;
  dismissedReturnAt?: string | null;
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
  getLatestStandaloneRedirect(
    fromSessionId: string,
  ):
    | { targetSessionId: string; reason: string }
    | undefined
    | Promise<{ targetSessionId: string; reason: string } | undefined>;
  listDuties(filter?: ListDutiesFilter): StandbyDuty[] | Promise<StandbyDuty[]>;
  createDuty(duty: StandbyDuty): StandbyDuty | Promise<StandbyDuty>;
  updateDuty(
    id: string,
    patch: UpdateDutyPatch,
  ): StandbyDuty | undefined | Promise<StandbyDuty | undefined>;
  appendEvent(
    event: StandbyEventRecord,
    maxEvents?: number,
  ): StandbyEventRecord | Promise<StandbyEventRecord>;
  listEvents(limit?: number): StandbyEventRecord[] | Promise<StandbyEventRecord[]>;
  close(): void | Promise<void>;
}
