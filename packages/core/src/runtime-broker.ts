export type BrokerBlockingSessionState =
  | 'running'
  | 'waiting-approval'
  | 'waiting-input'
  | 'in-flight';

export interface BrokerBlockingSession {
  agent: string;
  sessionId?: string;
  nativeId?: string;
  title?: string;
  state: BrokerBlockingSessionState;
}

export type BrokerBlockingRuntimeReason =
  | 'active-session'
  | 'in-flight-operation'
  | 'list-failed'
  | 'list-timeout'
  | 'list-incomplete';

export interface BrokerBlockingRuntime {
  agent: string;
  reason: BrokerBlockingRuntimeReason;
  activeSessions?: number;
  activeOperations?: number;
}

export interface BrokerBlockingDetails {
  activeSessions: number;
  activeOperations: number;
  unsettledReceipts: number;
  unackedDurableEvents: number;
  pendingBindings?: number;
  pendingApprovals: number;
  pendingQuestions: number;
  unknownRuntimes: number;
  blockingRuntimes: BrokerBlockingRuntime[];
  blockingSessions: BrokerBlockingSession[];
  pendingUpgrade?: boolean;
  reloadRecommended?: boolean;
  suggestion?: string;
}

export interface RuntimeBrokerStatusSummary {
  running: boolean;
  hosted: boolean;
  pid?: number;
  epoch?: string;
  startedAt?: string;
  brokerVersion?: string;
  hostVersion?: string;
  agents: string[];
  activeOperations: number;
  unsettledReceipts: number;
  activeSessions: number;
  unknownRuntimes: number;
  unackedDurableEvents: number;
  pendingBindings?: number;
  pendingApprovals: number;
  pendingQuestions: number;
  pendingUpgrade: boolean;
  reloadRecommended: boolean;
  blockingRuntimes: BrokerBlockingRuntime[];
  blockingSessions: BrokerBlockingSession[];
  suggestion?: string;
}

export interface RuntimeBrokerReloadResult {
  reloaded: boolean;
  forced: boolean;
  previousPid?: number;
  status: RuntimeBrokerStatusSummary;
}
