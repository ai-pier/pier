import type { Agent } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import type {
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainTriageVerdict,
} from './triage-model.ts';

export * from './triage-model.ts';

export const CAPTAIN_PLUGIN_ID = 'captain';
export const CAPTAIN_DEFAULT_OWNER_ID = 'admin';
export const CAPTAIN_PROJECTION_SCHEMA_VERSION = 1;

export type MattersDependency =
  | 'ready'
  | 'not_installed'
  | 'disabled'
  | 'restart_required'
  | 'incompatible'
  | 'unavailable';

export interface CaptainScope {
  kind: 'all' | 'groups';
  groupIds?: string[];
  includeDescendants: boolean;
  excludeGroupIds: string[];
  isolatedGroupIds: string[];
  /** Watch unassigned standalone first-level sessions when `kind === 'all'` (defaults to `true`). */
  watchStandaloneSessions?: boolean;
  /** Muted individual standalone session IDs excluded from Captain callbacks & observation. */
  excludeSessionIds?: string[];
}

export const DEFAULT_CAPTAIN_SCOPE: CaptainScope = {
  kind: 'all',
  includeDescendants: true,
  excludeGroupIds: [],
  isolatedGroupIds: [],
  watchStandaloneSessions: true,
  excludeSessionIds: [],
};

export interface CaptainChannelOverride {
  agent?: Agent;
  provider?: string | null;
  model?: string | null;
  effort?: string | null;
  permissionMode?: string | null;
  cwd?: string;
}

export interface CaptainInstance {
  workspaceId: string;
  ownerId: string;
  id: string;
  name: string;
  enabled: boolean;
  agent: Agent;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  cwd: string;
  sessionId?: string;
  generation: number;
  scope: CaptainScope;
  scopeCorrupted?: boolean;
  policyRevision: number;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type CaptainGenerationState = 'starting' | 'active' | 'retired' | 'failed';

export interface CaptainGeneration {
  captainId: string;
  generation: number;
  createRequestId: string;
  sessionId?: string;
  state: CaptainGenerationState;
  channelOverride?: CaptainChannelOverride;
  seededAt?: string;
  retiredAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CaptainSubjectRecord {
  captainId: string;
  subject: PluginSubject;
  capturedAt: string;
}

export interface CaptainPreference {
  workspaceId: string;
  ownerId: string;
  defaultCaptainId?: string;
  updatedAt: string;
}

export interface CaptainPolicyEntry {
  captainId: string;
  key: string;
  value: string;
  revision: number;
  updatedAt: string;
}

export type CaptainTurnState = 'open' | 'completed' | 'failed';

export interface CaptainTurnRecord {
  id: string;
  captainId: string;
  generation: number;
  sourceTurnId: string;
  inputRequestId: string;
  inputRef: string;
  state: CaptainTurnState;
  createdAt: string;
  updatedAt: string;
}

export type CaptainRouteAction = 'dispatch_existing' | 'create_matter' | 'ask_user';

export type CaptainRouteWatchState = 'watching' | 'settled';

export type CaptainRouteCallbackOutcome =
  | 'completed'
  | 'failed'
  | 'suppressed_decision'
  | 'cancelled';

export type CaptainWatchScopeKind = 'matter_lead' | 'standalone';

export interface CaptainWatchCursorRecord {
  captainId: string;
  sessionId: string;
  scopeKind: CaptainWatchScopeKind;
  matterId?: string;
  lastNotifiedTurnId?: string;
  lastNotifiedAt?: string;
  pendingCallbackRequestId?: string;
  pendingOutcome?: 'completed' | 'failed';
  updatedAt: string;
}

export type CaptainRouteState =
  | 'received'
  | 'waiting_user_confirmation'
  | 'claimed'
  | 'dispatching'
  | 'delivered'
  | 'failed'
  | 'uncertain';

export interface CaptainRouteReceipt {
  id: string;
  captainId: string;
  sourceTurnId: string;
  action: 'existing' | 'created';
  targetMatterId: string;
  targetSessionId: string;
  label: string;
  status: 'queued' | 'running' | 'waiting' | 'completed';
  worktreeManaged: boolean;
  ts: string;
}

export interface CaptainRouteRecord {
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
  receipt?: CaptainRouteReceipt;
  errorCode?: string;
  errorMessage?: string;
  watchState?: CaptainRouteWatchState;
  watchBaselineTurnId?: string;
  watchBaselineAt?: string;
  watchMergeKey?: string;
  callbackRequestId?: string;
  callbackOutcome?: CaptainRouteCallbackOutcome;
  settledAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type CaptainChoiceReason = 'ambiguous' | 'duplicate_in_progress';
export type CaptainChoiceState = 'pending' | 'claimed' | 'resolved' | 'cancelled' | 'expired';

export interface CaptainChoiceOption {
  optionId: string;
  kind: 'dispatch_existing' | 'create_matter' | 'cancel';
  label: string;
  matterId?: string;
  title?: string;
}

export interface CaptainChoiceRecord {
  id: string;
  routeId: string;
  captainId: string;
  sourceTurnId: string;
  options: CaptainChoiceOption[];
  selectedOptionId?: string;
  reason: CaptainChoiceReason;
  state: CaptainChoiceState;
  version: number;
  expiresAt?: string;
  createdAt: string;
  updatedAt: string;
}

export type CaptainInboxBucket = 'action_needed' | 'review' | 'info' | 'filtered';
export type CaptainInboxPriority = 'urgent' | 'high' | 'normal' | 'low';
export type CaptainInboxState =
  | 'open'
  | 'delegated'
  | 'replied'
  | 'snoozed'
  | 'dismissed'
  | 'archived'
  | 'resolved_externally'
  | 'superseded';

export interface CaptainInboxItem {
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
  state: CaptainInboxState;
  snoozeUntil?: string;
  replyRequestId?: string;
  peerSourceSessionId?: string;
  supersededByItemId?: string;
  closeReason?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export type CaptainTriageState = 'queued' | 'claimed' | 'completed' | 'failed';

export interface CaptainTriageQueueItem {
  id: string;
  captainId: string;
  itemId: string;
  state: CaptainTriageState;
  availableAt: string;
  batchId?: string;
  claimVersion: number;
  createdAt: string;
  updatedAt: string;
}

export interface CaptainCursorRecord {
  workspaceId: string;
  consumer: string;
  epoch: string;
  cursor: number;
  updatedAt: string;
}

export type CaptainOutboxState = 'pending' | 'published';

export interface CaptainOutboxRecord {
  eventKey: string;
  ownerId: string;
  type: CaptainEventType;
  resourceId: string;
  revision: number;
  payload: Record<string, unknown>;
  state: CaptainOutboxState;
  createdAt: string;
  updatedAt: string;
}

export type CaptainEventType =
  | 'route.dispatched'
  | 'choice.pending'
  | 'choice.resolved'
  | 'inbox.updated'
  | 'digest.ready'
  | 'handover.completed';

export interface CaptainCandidate {
  matterId: string;
  title: string;
  summary: string;
  activeCoordinatorSessionId: string | null;
  status: 'idle' | 'running' | 'waiting' | 'unavailable' | 'ambiguous';
}

export interface CaptainDigestSummary {
  kind: 'morning' | 'evening';
  completedCount: number;
  highlights: string[];
  carryOverCount: number;
  generatedAt: string;
}

export type CaptainProjectionState = 'idle' | 'routing' | 'briefing' | 'running' | 'waiting';

export interface CaptainProjectionCaptain {
  id: string;
  name: string;
  state: CaptainProjectionState;
  sessionId: string | null;
  agent: Agent;
  scope: {
    kind: 'all' | 'groups';
    groupCount?: number;
  };
}

export interface CaptainProjectionPendingItem {
  id: string;
  matterId: string;
  sessionId: string;
  title: string;
  summary: string;
  priority: CaptainInboxPriority;
  waitingSince: string;
}

export interface CaptainProjectionRecentRoute {
  id: string;
  captainId: string;
  action: 'existing' | 'created' | 'ambiguous';
  targetMatterId: string | null;
  targetSessionId: string | null;
  label: string;
  ts: string;
}

export interface CaptainProjectionResponse {
  schemaVersion: typeof CAPTAIN_PROJECTION_SCHEMA_VERSION;
  revision: number;
  captains: CaptainProjectionCaptain[];
  pendingItems: CaptainProjectionPendingItem[];
  recentRoutes: CaptainProjectionRecentRoute[];
  latestDigest: CaptainDigestSummary | null;
}

export interface CaptainStatusResponse {
  enabled: boolean;
  mattersDependency: MattersDependency;
  mattersMessage?: string;
  captainsCount: number;
  defaultCaptainId?: string;
  pendingCount: number;
  revision: number;
}
