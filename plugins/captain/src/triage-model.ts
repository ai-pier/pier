import type { CaptainChoiceRecord, CaptainInstance } from './model.ts';

export type CaptainRecord = CaptainInstance;

export type CaptainTriageVerdict = 'decision' | 'digest' | 'ignore';

export type CaptainDecisionSeverity = 'urgent' | 'decision' | 'attention';

export type CaptainDecisionSourceKind =
  | 'approval'
  | 'input'
  | 'escalation'
  | 'failed'
  | 'triage'
  | 'captain';

export type CaptainDecisionOptionAction = 'reply' | 'dismiss';

export interface CaptainDecisionOption {
  id: string;
  label: string;
  effect?: string;
  recommended?: boolean;
  action?: CaptainDecisionOptionAction;
}

export interface CaptainDecisionCard {
  id: string;
  captainId: string;
  matterId?: string;
  matterTitle?: string;
  sessionId: string;
  sessionTitle?: string;
  sourceTurnId?: string;
  sourceMessageId?: string;
  dedupeKey?: string;
  severity: CaptainDecisionSeverity;
  sourceKind: CaptainDecisionSourceKind;
  question: string;
  whyNeedsUser: string;
  evidence: string[];
  options: CaptainDecisionOption[];
  createdAt: string;
  updatedAt: string;
  triageReason?: string;
}

export type CaptainTriagePolicyPatternKind = 'matter' | 'category' | 'keyword' | 'source_kind';

export type CaptainTriagePolicyAction = 'digest' | 'ignore' | 'decision';

export interface CaptainTriagePolicy {
  id: string;
  ownerSubject: string;
  captainId?: string;
  matterId?: string;
  patternKind: CaptainTriagePolicyPatternKind;
  patternValue: string;
  action: CaptainTriagePolicyAction;
  note?: string;
  createdAt: string;
}

export type CaptainDigestEntryKind = 'progress' | 'completed' | 'filtered' | 'daily';

export type CaptainDigestActor = 'user' | 'captain' | 'auto';

export type CaptainDigestAction =
  | 'decided'
  | 'dispatched'
  | 'archived'
  | 'dismissed'
  | 'snoozed'
  | 'handed_off'
  | 'raised'
  | 'ops'
  | 'completed'
  | 'progress';

export interface CaptainDigestEntry {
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
  actor: CaptainDigestActor;
  action: CaptainDigestAction;
  basis?: string;
  outcome?: string;
  needsLook: boolean;
  seen: boolean;
  createdAt: string;
}

export type CaptainRunningMatterActivityKind =
  | 'lead_running'
  | 'lead_waiting_subtasks'
  | 'children_running';

export interface CaptainRunningMatterSummary {
  matterId: string;
  title: string;
  coordinatorSessionId?: string;
  state: 'running' | 'waiting' | 'idle';
  activityKind?: CaptainRunningMatterActivityKind;
  waitingCount?: number;
  runningDelegationCount?: number;
  activeChildCount?: number;
  summary?: string;
  updatedAt: string;
}

export interface CaptainBootstrapDigestEntry {
  id: string;
  matterId?: string;
  matterTitle?: string;
  sessionId?: string;
  title: string;
  summary: string;
  kind: CaptainDigestEntryKind;
  actor: CaptainDigestActor;
  action: CaptainDigestAction;
  basis?: string;
  outcome?: string;
  createdAt: string;
}

export interface CaptainBootstrapDigest {
  todayCount: number;
  hasMore: boolean;
  needsLook: boolean;
  unseenCount: number;
  latestSummary?: string;
  entries: CaptainBootstrapDigestEntry[];
  actionCount: number;
  hasMoreActions?: boolean;
  actionEntries: CaptainBootstrapDigestEntry[];
}

export interface CaptainBootstrapResponse {
  revision: string;
  captain: CaptainRecord | null;
  captains: CaptainRecord[];
  managedMatterCount: number;
  decisions: CaptainDecisionCard[];
  runningMatters: CaptainRunningMatterSummary[];
  digest: CaptainBootstrapDigest;
  policies: CaptainTriagePolicy[];
  choices?: CaptainChoiceRecord[];
}

export interface CaptainDecideInboxResponse {
  ok: true;
  receiptNote: string;
}

export interface CaptainLearnProgressResponse {
  ok: true;
  policy: CaptainTriagePolicy;
}
