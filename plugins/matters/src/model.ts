import { z } from 'zod';
import { PierError, resolveInheritedPermissionMode } from '@ai-pier/core';
import type {
  Activity,
  Agent,
  PierMcpAccess,
  Receipt,
  ReplySettings,
  SessionTurnFailure,
} from '@ai-pier/core';
import type { ColdStartLocale } from './cold-start.ts';
import {
  routingStandardRoles,
  type RoutingBudget,
  type RoutingNeed,
  type RoutingRiskLevel,
} from '@ai-pier/core/routing';
import type {
  DispatchContextRefs,
  MatterContextPacks,
  MatterContextPacksPatch,
} from './context-pack.ts';
import {
  formatCompactReceiptFields,
  receiptNeedsDeepRead,
  type DeliveryReceipt,
} from './delivery-receipt.ts';
import {
  formatCallbackActionLine,
  formatCallbackFailureAlerts,
  formatCallbackFailureFields,
  formatDelegationFailureSummary,
  isGenericFailureDigest,
} from './failure-format.ts';
import type { GlobalMemoryEntry } from './global-memory-model.ts';
import type { MemoryBudgetSummary } from './memory-budget.ts';
import {
  doneWhenInputArraySchema,
  formatDoneWhenCallbackField,
  formatDoneWhenEnvelopeLine,
  hasPendingDoneWhen,
  type DoneWhenItem,
  type DoneWhenItemInput,
  type DoneWhenItemUpdate,
} from './done-when.ts';
import {
  formatStallDuration,
  stallWatchdogLimits,
  type DelegationStallWatchdogState,
} from './stall-watchdog-model.ts';

export { resolveInheritedPermissionMode };

export const dispatchModes = routingStandardRoles;
export type DispatchMode = (typeof dispatchModes)[number];
export const dispatchModeHelp =
  '按任务选择 mode。work 开发（默认），general 通用，fast 简单操作。只读任务用 debug 故障排查、triage 分诊、visual 截图走查、architecture 架构设计、plan 独立方案、review 审查。';

export function isExecutionMode(mode: DispatchMode) {
  return mode === 'work' || mode === 'general' || mode === 'fast';
}

export const profileRoles = ['coordinator', ...dispatchModes] as const;
export type ProfileRole = (typeof profileRoles)[number];
const profile = z
  .strictObject({
    agent: z.string().optional(),
    provider: z.string().optional(),
    model: z.string().optional(),
    effort: z.string().optional(),
  })
  .optional();
export const rolePromptMaxLength = 4000;
const prompt = z.string().max(rolePromptMaxLength).optional();
export const matterSettingsSchema = z.strictObject({
  autoGroupEnabled: z.boolean(),
  autoWorktreeEnabled: z.boolean(),
  dispatchProfiles: z.partialRecord(z.enum(profileRoles), profile),
  rolePrompts: z.partialRecord(z.enum(profileRoles), prompt),
});
export type MatterSettings = z.infer<typeof matterSettingsSchema>;
export const matterSettingsPatch = matterSettingsSchema.partial();

export interface DelegationInput {
  requestId: string;
  state: 'dispatching' | 'delivered' | 'failed' | 'unknown';
  delivery?: 'start' | 'steer' | 'queue';
  turnId?: string;
  queuedId?: string;
  clientMessageId?: string;
  textPreview?: string;
  updatedAt?: string;
}

export const matterStatuses = ['active', 'archived'] as const;
export type MatterStatus = (typeof matterStatuses)[number];

export const matterSessionRoles = ['member', 'coordinator'] as const;
export type MatterSessionRole = (typeof matterSessionRoles)[number];

export const matterSessionWorkStates = ['active', 'done', 'archived'] as const;
export type MatterSessionWorkState = (typeof matterSessionWorkStates)[number];
export const matterSessionIndexStatuses = ['fresh', 'stale', 'unindexed'] as const;
export type MatterSessionIndexStatus = (typeof matterSessionIndexStatuses)[number];

export const matterContextModes = ['organize', 'collaborate'] as const;
export type MatterContextMode = (typeof matterContextModes)[number];

export const delegationStatuses = [
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
  'completed',
  'cancelled',
] as const;
export type DelegationStatus = (typeof delegationStatuses)[number];

export const matterMemoryKeyPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const matterLimits = {
  sessionSummaryChars: 500,
  maxSessionTags: 8,
  sessionTagChars: 40,
  sessionDigestChars: 400,
  replyPreviewChars: 100,
  titleChars: 120,
  summaryChars: 2000,
  envelopeMemoryKeys: 12,
  memoryTitleChars: 120,
  memoryContentChars: 16_000,
  goalChars: 1000,
  acceptanceChars: 2000,
  maxAutoRounds: 100,
  defaultMaxAutoRounds: 20,
  maxDepth: 16,
  escalationReasonChars: 1000,
  maxEscalationOptions: 6,
  escalationOptionChars: 200,
  escalationCustomReplyChars: 1000,
  maxCallbackBatchWindowMs: 60_000,
} as const;

export const matterDefaultPermissionModes = ['full-access', 'auto', 'ask', 'read-only'] as const;
export type MatterDefaultPermissionMode = (typeof matterDefaultPermissionModes)[number];

export const matterGrantModes = ['read-only', 'collaborate'] as const;
export type MatterGrantMode = (typeof matterGrantModes)[number];

export interface MatterGrantSummary {
  grantId: string;
  matterId: string;
  mode: MatterGrantMode;
  subject?: string;
  issuedBy?: string;
  expiresAt: string;
  createdAt: string;
}

export interface IssuedMatterGrant extends MatterGrantSummary {
  token: string;
}

export interface IssueMatterGrantInput {
  mode?: MatterGrantMode;
  /** Lifetime in seconds (default 3600, min 1, max 2592000). */
  ttlSeconds?: number;
  subject?: string;
}

export interface MatterPolicy {
  defaultMaxAutoRounds: number;
  autoWakeSupervisors: boolean;
  defaultPermissionMode?: MatterDefaultPermissionMode;
  callbackBatchWindowMs?: number;
  defaultStallTimeoutMs?: number;
  stallEscalationAlerts?: number;
}

export interface MatterPolicyInput {
  defaultMaxAutoRounds?: number;
  autoWakeSupervisors?: boolean;
  defaultPermissionMode?: MatterDefaultPermissionMode | null;
  callbackBatchWindowMs?: number | null;
  defaultStallTimeoutMs?: number | null;
  stallEscalationAlerts?: number | null;
}

export interface Matter {
  id: string;
  parentId: string | null;
  title: string;
  summary: string;
  status: MatterStatus;
  sortOrder?: number;
  ownerId?: string;
  scopeKey?: string;
  sourceGroupKey?: string;
  policy: MatterPolicy;
  contextPacks?: MatterContextPacks;
  createdAt: string;
  updatedAt: string;
}

export function defaultMatterContextMode(role: MatterSessionRole = 'member'): MatterContextMode {
  return role === 'coordinator' ? 'collaborate' : 'organize';
}

export interface UpdateMatterSessionIndexInput {
  /** Optional target matter ID when a session has bindings in multiple matters. */
  matterId?: string;
  summary?: string | null;
  tags?: string[];
  workState?: MatterSessionWorkState;
  receipt?: DeliveryReceipt | null;
  delegationId?: string;
  /** Optional optimistic guard: reject if the session was rebound to a different matter. */
  expectedMatterId?: string;
  indexedSessionUpdatedAt?: string;
  indexedBy?: string;
}

export interface MatterRosterSummary {
  total: number;
  returned: number;
  active: number;
  dirty: number;
  fresh: number;
  stale: number;
  unindexed: number;
  done: number;
  archived: number;
  running: number;
}

export interface MatterContextFilter {
  query?: string;
  onlyActive?: boolean;
  includeDescendants?: boolean;
}

export function computeMatterSessionIndexStatus({
  summary,
  workState,
  indexedSessionUpdatedAt,
  sessionUpdatedAt,
}: {
  summary?: string | null;
  workState: MatterSessionWorkState;
  indexedSessionUpdatedAt?: string;
  sessionUpdatedAt?: string;
}): { indexStatus: MatterSessionIndexStatus; dirty: boolean } {
  let indexStatus: MatterSessionIndexStatus = 'unindexed';
  if (summary?.trim()) {
    indexStatus =
      indexedSessionUpdatedAt &&
      (!sessionUpdatedAt || compareMatterTimestamps(sessionUpdatedAt, indexedSessionUpdatedAt) <= 0)
        ? 'fresh'
        : 'stale';
  }
  return {
    indexStatus,
    dirty: indexStatus === 'stale' || (indexStatus === 'unindexed' && workState === 'active'),
  };
}

export function compareMatterTimestamps(a: string, b: string) {
  const iso = /^\d{4}-\d{2}-\d{2}(?:T|$)/;
  if (iso.test(a) && iso.test(b)) {
    const diff = Date.parse(a) - Date.parse(b);
    if (!Number.isNaN(diff)) return diff;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

export function matchesMatterMember(member: MatterMemberSummary, filter: MatterContextFilter) {
  if (filter.onlyActive && member.workState !== 'active') return false;
  const query = filter.query?.trim().toLowerCase();
  return (
    !query ||
    [
      member.title,
      member.summary,
      ...(member.tags ?? []),
      member.lastDigest,
      member.cwd,
      member.sessionId,
      member.matterTitle,
    ].some((value) => value?.toLowerCase().includes(query))
  );
}

interface MatterSessionIndex {
  summary?: string;
  tags?: string[];
  workState: MatterSessionWorkState;
  lastDigest?: string;
  receipt?: DeliveryReceipt;
  indexedSessionUpdatedAt?: string;
  indexedAt?: string;
}

export interface MatterSessionBinding extends MatterSessionIndex {
  focused?: false;
  indexedBy?: string;
  sessionId: string;
  matterId: string;
  role: MatterSessionRole;
  contextMode: MatterContextMode;
  introducedSignature?: string;
  handedOverTo?: string;
  lastReplyAt?: string;
  lastReplyPreview?: string;
  joinedAt: string;
  updatedAt: string;
}

export const progressMemoryKey = 'handover-progress';

export interface MatterMemoryEntry {
  id: string;
  matterId: string;
  key: string;
  title: string;
  content: string;
  updatedBy?: string;
  updatedAt: string;
}

export interface InheritedMemoryGroup {
  matterId: string;
  matterTitle: string;
  depth: number;
  entries: MatterMemoryEntry[];
}

export interface EffectiveMatterMemory {
  matterId: string;
  global?: GlobalMemoryEntry[];
  ancestors: InheritedMemoryGroup[];
  own: MatterMemoryEntry[];
  budget?: MemoryBudgetSummary;
}

export interface MatterEscalation {
  reason: string;
  options?: string[];
  raisedBy: string;
  raisedAt: string;
  escalationRevision?: number;
  resolvedAt?: string;
  resolution?: string;
  resolvedRequestId?: string;
  resolvedTarget?: 'child' | 'supervisor';
  resolvedOptionIndex?: number;
}

export interface MatterPendingEscalationClaim {
  requestId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  /** Structured option decision; absent for free-text decisions. */
  optionIndex?: number;
  /** Free-text decision; absent for structured option decisions. */
  customText?: string;
}

/** Exactly one of optionIndex / customText must be present for a resolution decision. */
export interface EscalationDecision {
  optionIndex?: number;
  customText?: string;
}

export const worktreePolicies = ['auto', 'create', 'none'] as const;
export type WorktreePolicy = (typeof worktreePolicies)[number];

export interface DispatchMatterInput {
  matterId: string;
  supervisorSessionId?: string;
  callerSessionId?: string;
  delegate?: boolean;
  agent?: Agent;
  cwd?: string;
  text: string;
  goal: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItemInput[];
  stallTimeoutMs?: number;
  childRole?: MatterSessionRole;
  role?: string;
  risk?: RoutingRiskLevel;
  needs?: RoutingNeed[];
  budget?: RoutingBudget;
  useContextPack?: boolean;
  contextRefs?: DispatchContextRefs;

  deviceId?: string;
  settings?: ReplySettings;
  pierMcp?: PierMcpAccess;
  maxAutoRounds?: number;
  requestId?: string;
  mode?: DispatchMode;
  targetDelegationId?: string;
  worktree?: WorktreePolicy;
  branch?: string;
  baseBranch?: string;
}

const dispatchFacts = z.strictObject({
  dispatchMode: z.enum(dispatchModes),
  targetDelegationId: z.string().optional(),
  worktreeManaged: z.boolean(),
  worktreePath: z.string().optional(),
  worktreeBranch: z.string().optional(),
  worktreeRepoRoot: z.string().optional(),
  worktreeBaseBranch: z.string().optional(),
  worktreeBaseCommit: z.string().optional(),
});
export type DispatchFacts = z.infer<typeof dispatchFacts>;

export interface MatterDelegation extends Partial<DispatchFacts> {
  cwd?: string;
  deviceId?: string;
  id: string;
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  goal: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItem[];
  stallTimeoutMs?: number;
  stallWatchdog?: DelegationStallWatchdogState;
  status: DelegationStatus;
  autoRounds: number;
  maxAutoRounds: number;
  lastChildActivity?: Activity['state'];
  lastSummary?: string;
  receipt?: DeliveryReceipt;
  escalation?: MatterEscalation;
  escalationRevision: number;
  pendingEscalationClaim?: MatterPendingEscalationClaim;
  inputRev: number;
  pendingCallback: boolean;
  pendingSince?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ResolveDelegationEscalationInput {
  requestId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  /** Structured option decision; mutually exclusive with customText. */
  optionIndex?: number;
  /** Free-text decision; mutually exclusive with optionIndex. */
  customText?: string;
}

/** Trim and validate a human free-text decision. Returns undefined when empty/invalid? No — throws via caller. */
export function normalizeCustomEscalationText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PierError('invalid_request', '自定义拍板意见必须是文本。', 400);
  }
  const text = raw.trim();
  if (!text) {
    throw new PierError('invalid_request', '自定义拍板意见不能为空。', 400);
  }
  if (text.length > matterLimits.escalationCustomReplyChars) {
    throw new PierError(
      'invalid_request',
      `自定义拍板意见不能超过 ${matterLimits.escalationCustomReplyChars} 字。`,
      400,
    );
  }
  return text;
}

export interface CreateMatterContext {
  dispatch?: DispatchFacts;
  matterId: string;
  role?: MatterSessionRole;
  contextMode?: MatterContextMode;
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItemInput[];
  stallTimeoutMs?: number;
  maxAutoRounds?: number;
  coordinatorHintAddon?: string;
}

export interface MatterMemberSummary extends MatterSessionIndex {
  matterId?: string;
  matterTitle?: string;
  indexStatus: MatterSessionIndexStatus;
  dirty: boolean;
  sessionId: string;
  title: string;
  agent?: Agent;
  deviceId?: string;
  deviceName?: string;
  cwd?: string;
  activity?: Activity;
  role: MatterSessionRole;
  contextMode: MatterContextMode;
  roleIntroduced?: boolean;
  updatedAt?: string;
}

export interface MatterContextSnapshot {
  matter: Matter;
  ancestors: Pick<Matter, 'id' | 'parentId' | 'title' | 'summary'>[];
  children: Array<
    Pick<Matter, 'id' | 'parentId' | 'title' | 'summary' | 'status'> & {
      memberCount: number;
      coordinatorCount: number;
      activeDelegations: number;
      needsHumanCount: number;
    }
  >;
  memory: EffectiveMatterMemory;
  rosterSummary: MatterRosterSummary;
  filters?: MatterContextFilter;
  members: MatterMemberSummary[];
  delegations: MatterDelegation[];
  session?: {
    sessionId: string;
    role: MatterSessionRole;
    contextMode: MatterContextMode;
    handedOverTo?: string;
    supervisedBy: MatterDelegation[];
    supervising: MatterDelegation[];
  };
}

export interface MatterWorkspaceCapabilities {
  serverEscalationResolve: boolean;
}

export interface MatterProjectRoot {
  matterId: string;
  rootKey: string;
  displayPath: string;
  addedAt: string;
  addedByRequestId?: string;
}

export const intakeDecisions = [
  'create_matter',
  'join_as_coordinator',
  'duplicate_in_progress',
  'suggest_only',
  'skip_task',
  'standalone',
] as const;
export type MatterIntakeDecision = (typeof intakeDecisions)[number];
export const intakeRouteSchema = z.strictObject({
  intakeId: z.uuid().optional(),
  itemKey: z.string().trim().min(1).max(64).optional(),
  expectedVersion: z.string().optional(),
  decision: z.enum(intakeDecisions),
  matterId: z.uuid().optional(),
  matterIds: z.array(z.uuid()).max(20).optional(),
  parentId: z.uuid().nullable().optional(),
  duplicateSessionId: z.string().trim().min(1).max(200).optional(),
  title: z.string().trim().min(1).max(matterLimits.titleChars).optional(),
  goal: z.string().trim().min(1).max(matterLimits.goalChars).optional(),
  reason: z.string().trim().min(1).max(1000).optional(),
  projectPaths: z.array(z.string().min(1).max(4096)).max(12).optional(),
});
export type MatterIntakeRouteInput = z.infer<typeof intakeRouteSchema>;
export type MatterIntakeSuggestion = Omit<MatterIntakeRouteInput, 'intakeId' | 'decision'> & {
  initiatedBy: 'agent' | 'after_turn';
  suggestedInputRev: number;
  queuedClientMessageIds?: string[];
};
export interface PendingIntakeWakeup {
  requestId: string;
  mode: 'apply' | 'dismiss';
  inputRev: number;
  sending?: boolean;
  failed?: { reason: string; deliveryUnknown: boolean };
}
export interface MatterIntakeRecord {
  requestId: string;
  initialRoleVersion?: string;
  sessionId?: string;
  cwd: string;
  rootKey?: string;
  decision?: MatterIntakeDecision;
  pending?: MatterIntakeRouteInput;
  targetMatterId?: string;
  duplicateSessionId?: string;
  createdMatterId?: string;
  createdTitle?: string;
  createdSummary?: string;
  suggestion?: MatterIntakeSuggestion;
  suggestionShownAt?: string;
  suggestionDismissedAt?: string;
  undoneAt?: string;
  lockedStandalone: boolean;
  inputRev: number;
  manualOverride: boolean;
  pendingWakeup?: PendingIntakeWakeup;
  createdAt: string;
  updatedAt: string;
  canUndo?: boolean;
  projectName?: string;
}
export interface MatterIntakeCandidates {
  instruction?: string;
  focusMatterId?: string;
  linkedMatters?: string[];
  pending?: Array<{ intakeId: string; version: string; title?: string }>;
  intakeId: string;
  cwd: string;
  projectName?: string;
  repoRoot?: string;
  rootKey?: string;
  parentProjectMatter?: Matter;
  candidateParentMatters?: Array<{
    matterId: string;
    title: string;
    summary: string;
    matchedPaths: string[];
  }>;
  matchingMatters: Array<{
    matterId: string;
    title: string;
    summary: string;
    coordinators: Array<{ sessionId: string; goal: string }>;
    runningSessions: Array<{ sessionId: string; goal: string }>;
  }>;
}
export type MatterIntakeResult = MatterIntakeRecord & {
  status?: 'waiting_user_confirmation';
  instruction?: string;
};

export interface MatterWorkspaceSnapshot {
  settings?: MatterSettings;
  intakes?: MatterIntakeRecord[];
  unboundCoordinatorIds?: string[];
  /** Visible in the catalog while a dispatch is still waiting for its native receipt. */
  pendingSessionIds?: string[];
  enabled: true;
  revision: number;
  matters: Matter[];
  bindings: MatterSessionBinding[];
  delegations: MatterDelegation[];
  memoryCounts: Record<string, number>;
  globalMemoryCount?: number;
  globalMemoryRevision?: number;
  capabilities?: MatterWorkspaceCapabilities;
}

export interface CreateMatterInput {
  title: string;
  parentId?: string | null;
  summary?: string;
  ownerId?: string;
  scopeKey?: string;
  sourceGroupKey?: string;
  policy?: MatterPolicyInput;
  contextPacks?: MatterContextPacks;
}

export interface BootstrapMatterMemoryInput {
  key?: string;
  title?: string;
  content: string;
  updatedBy?: string;
}

export interface BootstrapMatterInput extends CreateMatterInput {
  /** Optional starter template ID applied as editable defaults during bootstrap. */
  templateId?: string;
  /** Mode A: promote an existing session in-place as coordinator (`role: 'coordinator'`, `contextMode: 'collaborate'`). */
  coordinatorSessionId?: string;
  /** Mode B: launch a brand-new coordinator session immediately with this initial prompt/goal. */
  prompt?: string;
  /** Mode B (cold-start): launch a brand-new coordinator with the default onboarding prompt when `prompt` is omitted or blank. */
  launchCoordinator?: boolean;
  /** Language locale for generated cold-start coordinator prompt. */
  locale?: ColdStartLocale;
  agent?: Agent;
  /** Inferred by the create form. Used only when neither the caller nor the coordinator preset selects a runtime. */
  fallbackAgent?: Agent;
  cwd?: string;
  deviceId?: string;
  permissionMode?: string;
  provider?: string;
  model?: string;
  effort?: string;
  settings?: ReplySettings;
  pierMcp?: PierMcpAccess;
  requestId?: string;
  /** Optional git worktree isolation policy when launching a new coordinator session. */
  worktree?: WorktreePolicy;
  branch?: string;
  baseBranch?: string;
  /** Optional initial shared memory written synchronously when bootstrapping (defaults to key: 'context'). */
  initialMemory?: BootstrapMatterMemoryInput;
  /** Optional batch of initial shared memories (up to 8 entries); overrides template skeletons when provided. */
  initialMemories?: UpsertMatterMemoryInput[];
}

export interface BootstrapMatterResult {
  matter: Matter;
  templateId?: string;
  coordinatorSessionId?: string;
  binding?: MatterSessionBinding;
  memory?: MatterMemoryEntry;
  memories?: MatterMemoryEntry[];
  receipt?: Receipt;
  worktree?: import('./worktree.ts').WorktreeInfo;
  worktreeManaged?: boolean;
  coordinatorHint?: string;
  instruction?: string;
}

export type AssignMatterSessionResult = MatterSessionBinding & {
  coordinatorHint?: string;
  instruction?: string;
};

export interface UpdateMatterInput {
  title?: string;
  parentId?: string | null;
  summary?: string;
  status?: MatterStatus;
  scopeKey?: string | null;
  policy?: MatterPolicyInput;
  contextPacks?: MatterContextPacksPatch | null;
}

export interface AssignMatterSessionInput {
  sessionId: string;
  role?: MatterSessionRole;
  contextMode?: MatterContextMode;
  /** Optional one-time template coordinator hint add-on (<= 80 chars), consumed on first envelope. */
  pendingHintAddon?: string | null;
}

export interface UpsertMatterMemoryInput extends CreateMatterMemoryInput {
  key: string;
}

export interface CreateMatterMemoryInput {
  title: string;
  content: string;
  updatedBy?: string;
}

export interface CreateDelegationInput {
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  goal: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItemInput[];
  stallTimeoutMs?: number;
  maxAutoRounds?: number;
}

export interface UpdateDelegationInput {
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItemInput[] | null;
  doneWhenUpdates?: readonly DoneWhenItemUpdate[];
  stallTimeoutMs?: number | null;
  status?: DelegationStatus;
  maxAutoRounds?: number;
  lastSummary?: string;
  receipt?: DeliveryReceipt | null;
  escalation?: MatterEscalation | null;
  resetAutoRounds?: boolean;
}

export interface MatterEnvelopeInfo {
  matterId: string;
  matterTitle: string;
  ancestorTitles?: readonly string[];
  role: MatterSessionRole;
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  doneWhen?: readonly DoneWhenItem[];
  memoryKeys?: readonly string[];
  globalMemoryKeys?: readonly string[];
  coordinatorHintAddon?: string;
  hasMcp: boolean;
}

export interface ParsedMatterEnvelope {
  matterId: string;
  matterTitle: string;
  role: MatterSessionRole;
  supervisorSessionId?: string;
  path?: string;
}

export interface MatterCallbackEventItem {
  delegationId: string;
  childSessionId: string;
  childTitle: string;
  matterId: string;
  matterTitle: string;
  goal: string;
  status: DelegationStatus;
  autoRounds: number;
  maxAutoRounds: number;
  finalReply?: string;
  digest: string;
  receipt?: DeliveryReceipt;
  lastChildActivity?: Activity['state'];
  lastFailure?: SessionTurnFailure;
  escalationReason?: string;
  escalationOptions?: readonly string[];
  doneWhen?: readonly DoneWhenItem[];
  eventType?: 'no_progress';
  stalledMs?: number;
  stallAlertCount?: number;
  stallEscalationAlerts?: number;
}

const MATTER_OPEN = '<pier-matter>';
const MATTER_CLOSE = '</pier-matter>';
const MATTER_REGEX = /\n*<pier-matter>\n([\s\S]*?)\n<\/pier-matter>\s*$/;

const CALLBACK_OPEN_PREFIX = '<pier-matter-events';
const CALLBACK_OPEN = '<pier-matter-events>';
const CALLBACK_CLOSE = '</pier-matter-events>';
const CALLBACK_REGEX =
  /^<pier-matter-events(?:\s+requestId="([^"\r\n<>]+)")?>\r?\n([\s\S]*?)\r?\n<\/pier-matter-events>/;
const REDIRECT_NOTICE_PREFIX = /^\[自动转投：[^\r\n]+\]\r?\n+/;

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/**
 * Compact, pull-based role pointer returned when an existing session is promoted
 * to coordinator in-place (via bootstrap or assign) so mid-turn self-bootstrapping
 * sessions immediately recognize their coordinator role without bloated context.
 */
export function formatCompactCoordinatorHint(matterTitle: string, addon?: string): string {
  const title = cleanInline(matterTitle, 80);
  const base = `已设为「${title}」主控（Coordinator）：统筹与验收为主、重活优先派发子会话，按需拉取记忆与花名册并沉淀关键决策。`;
  const cleanAddon = addon?.trim() ? cleanInline(addon, 80) : '';
  return cleanAddon ? `${base} ${cleanAddon}` : base;
}

/**
 * Append a compact, strictly opt-in <pier-matter> pointer ONLY on the initial turn
 * of an actively collaborating session inside a Matter. Full memory stays pull-based via MCP.
 */
export function formatMatterEnvelope(
  text: string,
  info: MatterEnvelopeInfo,
  instructions?: { rule?: string; lines: string[] },
): string {
  const pathParts = [...(info.ancestorTitles ?? []), info.matterTitle].map((t) =>
    cleanInline(t, 80),
  );
  const headerParts = [
    `matter=${cleanInline(info.matterTitle, 100)}`,
    `id=${info.matterId}`,
    `role=${info.role}`,
  ];
  if (pathParts.length > 1) headerParts.push(`path=${pathParts.join(' / ')}`);
  if (info.supervisorSessionId) headerParts.push(`supervisor=${info.supervisorSessionId}`);

  const lines: string[] = [headerParts.join(' | ')];
  if (info.goal) lines.push(`goal=${cleanInline(info.goal, 240)}`);
  if (info.acceptanceCriteria)
    lines.push(`acceptance=${cleanInline(info.acceptanceCriteria, 240)}`);
  const doneWhenLine = formatDoneWhenEnvelopeLine(info.doneWhen);
  if (doneWhenLine) lines.push(doneWhenLine);
  if (info.memoryKeys?.length) {
    lines.push(
      `memory_keys=${info.memoryKeys.slice(0, matterLimits.envelopeMemoryKeys).join(', ')}`,
    );
  }
  if (info.globalMemoryKeys?.length) {
    lines.push(
      `global_memory_keys=${info.globalMemoryKeys.slice(0, matterLimits.envelopeMemoryKeys).join(', ')}`,
    );
  }
  if (instructions) {
    if (instructions.rule) lines.unshift(instructions.rule);
    lines.push(...instructions.lines);
  } else if (info.role === 'coordinator') {
    const send = info.hasMcp ? 'session_send' : 'pier send --as-agent';
    const assign = info.hasMcp ? 'matter_assign' : 'pier matter assign';
    const dispatch = info.hasMcp
      ? 'matter_dispatch'
      : 'pier matter dispatch --supervisor 自身会话ID';
    lines.push(
      '[hint] 你是主控（Coordinator）：保持轻量可响应；除速查、拍板与汇报外，写码/查日志/长排查默认委派子会话异步执行；互不依赖的多项任务直接并行派发，不串行干等。',
      info.hasMcp
        ? '先用 matter_context 读记忆与花名册，按需 sessions_find / session_read 查进展。'
        : '未挂载 MCP：先 pier matter show 读记忆与花名册，按需 pier find / pier read。',
      `重任务/隔离/切模型默认用 ${dispatch} 派发非阻塞子会话（先查重，仅复用健康且原通道可用的会话：组内 ${send}、组外 ${assign}；旧会话因通道移除/模型不兼容/额度耗尽/鉴权失效失败时停发 ${send}，改用健康通道新派并借 contextRefs.sessionIds 接力；原因不明先 session_read）。`,
      '需可见协作交付用事项会话（spawn_agent 对他人不可见）。默认继承主控运行时/目录/设备，切换前查 workspace_devices 或 pier doctor。',
      `冲突感知与周知：依赖变更用 ${send} 通知受影响会话并告知用户。`,
      info.hasMcp
        ? '沉淀背景记忆：matter_memory_upsert 共享决策；回调后 session_read 验收、matter_delegate(status="completed") 收口、matter_session_note 记摘要（workState="done" 勿用于主控会话）；拍板用 matter_escalate。'
        : '用 pier matter memory 记决策，pier matter note 写摘要（--state done 勿用于主控会话）；遇阻塞说明。',
    );
  } else if (info.hasMcp) {
    lines.push(
      '[hint] 你处于事项协作模式（执行成员）：需要项目背景或已定决策时调用 matter_context 按需读取继承记忆；若发现与组内约束冲突或遇到无法自主决定的阻塞问题，明确说明卡点与选项等待主控或用户决策。',
    );
  } else {
    lines.push(
      `[hint] 你处于事项协作模式（执行成员，当前未挂载 Pier MCP）：需要项目背景或已定决策时可用 \`pier matter show ${info.matterId}\` 按需读取继承记忆；推进当前目标时如发现与既有背景冲突或遇到阻塞/需拍板问题，请明确说明卡点与建议选项。`,
    );
  }
  if (info.role === 'coordinator' && info.coordinatorHintAddon?.trim()) {
    lines.push(cleanInline(info.coordinatorHintAddon, 80));
  }
  const body = lines.join('\n').replace(/<\/?pier-matter>/gi, (tag) => '&lt;' + tag.slice(1));
  const block = `${MATTER_OPEN}\n${body}\n${MATTER_CLOSE}`;
  const base = text.trimEnd();
  return base ? `${base}\n\n${block}` : block;
}

export function parseMatterEnvelope(rawText: string): {
  text: string;
  matter?: ParsedMatterEnvelope;
} {
  if (!rawText || !rawText.includes(MATTER_OPEN)) {
    return { text: rawText };
  }
  const match = MATTER_REGEX.exec(rawText);
  if (!match) return { text: rawText };
  const firstLine = match[1].split('\n', 2).find((line) => line.startsWith('matter=')) ?? '';
  let matterId = '';
  let matterTitle = '';
  let role: MatterSessionRole = 'member';
  let supervisorSessionId: string | undefined;
  let path: string | undefined;
  for (const seg of firstLine.split(' | ')) {
    if (seg.startsWith('matter=')) matterTitle = seg.slice(7).trim();
    else if (seg.startsWith('id=')) matterId = seg.slice(3).trim();
    else if (seg.startsWith('role=')) {
      const r = seg.slice(5).trim();
      if (r === 'coordinator' || r === 'member') role = r;
    } else if (seg.startsWith('supervisor=')) {
      supervisorSessionId = seg.slice(11).trim();
    } else if (seg.startsWith('path=')) {
      path = seg.slice(5).trim();
    }
  }
  if (!matterId) return { text: rawText };
  return {
    text: rawText.slice(0, match.index).trimEnd(),
    matter: {
      matterId,
      matterTitle: matterTitle || matterId,
      role,
      ...(supervisorSessionId && { supervisorSessionId }),
      ...(path && { path }),
    },
  };
}

/** Format coalesced child completion/escalation events for waking a supervisor session. */
export function formatMatterCallbackEnvelope(
  items: readonly MatterCallbackEventItem[],
  options?: { requestId?: string },
): string {
  const lines = items.map((item) => {
    const parts = [
      `- child=${cleanInline(item.childTitle, 80)}`,
      `sessionId=${item.childSessionId}`,
      `delegationId=${item.delegationId}`,
      `matter=${cleanInline(item.matterTitle, 60)}`,
      `status=${item.status}`,
      ...(item.eventType === 'no_progress'
        ? [
            'event=no_progress',
            ...(item.stalledMs !== undefined
              ? [`stalledFor=${formatStallDuration(item.stalledMs, true)}`]
              : []),
            ...(item.stallAlertCount !== undefined
              ? [
                  `stallAlert=${item.stallAlertCount}${item.stallEscalationAlerts ? `/${item.stallEscalationAlerts}` : ''}`,
                ]
              : []),
            ...(item.lastChildActivity ? [`lastActivity=${item.lastChildActivity}`] : []),
          ]
        : []),
      `rounds=${item.autoRounds}/${item.maxAutoRounds}`,
      `goal=${JSON.stringify(cleanInline(item.goal, 180))}`,
    ];
    const doneWhenField = formatDoneWhenCallbackField(item.doneWhen);
    if (doneWhenField) parts.push(doneWhenField);
    const effectiveDigest =
      item.lastFailure && isGenericFailureDigest(item.digest)
        ? formatDelegationFailureSummary(item.lastFailure)
        : item.digest;
    if (item.receipt) {
      parts.push(...formatCompactReceiptFields(item.receipt));
      if (effectiveDigest?.trim()) {
        parts.push(`digest=${JSON.stringify(cleanInline(effectiveDigest, 160))}`);
      }
    } else {
      parts.push(`digest=${JSON.stringify(cleanInline(effectiveDigest, 260))}`);
    }
    if (item.lastFailure) {
      parts.push(...formatCallbackFailureFields(item.lastFailure));
    }
    if (item.escalationReason) {
      parts.push(`escalation=${JSON.stringify(cleanInline(item.escalationReason, 200))}`);
    }
    if (item.escalationOptions?.length) {
      parts.push(`options=${JSON.stringify(item.escalationOptions.slice(0, 6))}`);
    }
    return parts.join(' | ');
  });
  const hasWaitingApproval = items.some((item) => item.status === 'waiting-approval');
  const hasEscalation = items.some(
    (item) => item.status === 'needs-human' || Boolean(item.escalationReason),
  );
  const hasFailure = items.some(
    (item) => Boolean(item.lastFailure) || item.lastChildActivity === 'failed',
  );
  const hasInterrupted = items.some((item) => item.lastChildActivity === 'interrupted');
  const hasNoProgress = items.some((item) => item.eventType === 'no_progress');
  const hasUnverifiedDoneWhen = items.some((item) => hasPendingDoneWhen(item.doneWhen));
  const allCleanReceipts =
    !hasWaitingApproval &&
    !hasEscalation &&
    !hasFailure &&
    !hasInterrupted &&
    !hasNoProgress &&
    !hasUnverifiedDoneWhen &&
    items.length > 0 &&
    items.every((item) => Boolean(item.receipt) && !receiptNeedsDeepRead(item.receipt));

  const alerts: string[] = [];
  if (hasNoProgress) {
    alerts.push(
      'no_progress 巡检告警：子会话已持续无实质进展，可重试/改派，或用 pier matter cancel <id> 取消并回收；若下一窗口仍无进展将自动升级至人工待介入。',
    );
  }
  if (hasInterrupted) {
    alerts.push(
      '人工中断：子会话已被人工中断，可静默留存或视需要与用户确认原因及关联会话处理，勿擅自重启。',
    );
  }
  if (hasUnverifiedDoneWhen) {
    alerts.push(
      'doneWhen 清单：存在待核销或未通过验收项，请逐条核对后用 matter_delegate(delegationId, doneWhenUpdates=[...]) / pier matter delegation <id> --check <itemId=passed::evidence> 留证再收口。',
    );
  }
  if (hasWaitingApproval) {
    alerts.push('waiting-approval 仅通知用户处理原生审批，禁止代批或提前验收。');
  }
  if (hasEscalation) {
    alerts.push('escalation / needs-human 请优先评估卡点，决定继续推进或升级人工拍板。');
  }
  alerts.push(...formatCallbackFailureAlerts(items));
  const actionLine = formatCallbackActionLine(items, allCleanReceipts);

  const metadata = lines.join('\n');
  const safeRequestId = options?.requestId?.replace(/["<>\r\n\t]/g, '').trim();
  const openTag = safeRequestId
    ? `<pier-matter-events requestId="${safeRequestId}">`
    : CALLBACK_OPEN;
  const header = [
    openTag,
    ...(metadata.length < 56_000
      ? lines
      : items.map((item) => {
          const compactFailure = item.lastFailure
            ? ' | ' + formatCallbackFailureFields(item.lastFailure).slice(0, 3).join(' | ')
            : '';
          const compactDigest =
            item.lastFailure && isGenericFailureDigest(item.digest)
              ? formatDelegationFailureSummary(item.lastFailure)
              : item.digest;
          return `- sessionId=${item.childSessionId} | delegationId=${item.delegationId} | status=${item.status}${compactFailure} | digest=${JSON.stringify(cleanInline(compactDigest, 100))}`;
        })),
    CALLBACK_CLOSE,
    '',
  ].join('\n');
  const footer = [...alerts, actionLine].join('\n');
  const finals = items.filter(
    (item): item is MatterCallbackEventItem & { finalReply: string } => !!item.finalReply,
  );
  if (!finals.length) return header + '\n' + footer;
  const budget = Math.min(56_000, 63_999 - header.length - footer.length - 1);
  const share = Math.floor(budget / finals.length);
  const replies = finals.map(({ delegationId, finalReply }) => {
    const label = `子会话终稿（${delegationId}）\n`;
    const suffix = '\n（终稿已截断）';
    const limit = Math.min(30_000, share - label.length - suffix.length - 2);
    if (limit <= 0) return '';
    const text =
      finalReply.length > limit
        ? finalReply.slice(0, limit).replace(/[\uD800-\uDBFF]$/, '') + suffix
        : finalReply;
    return label + text + '\n\n';
  });
  return header + '\n' + replies.join('') + footer;
}

export function parseMatterCallbackEnvelope(rawText: string): {
  isCallback: boolean;
  requestId?: string;
  items: Array<{
    childTitle: string;
    childSessionId: string;
    delegationId: string;
    matterTitle: string;
    status: string;
    rounds?: string;
  }>;
  body: string;
} {
  if (!rawText || !rawText.startsWith(CALLBACK_OPEN_PREFIX)) {
    return { isCallback: false, items: [], body: rawText };
  }
  const match = CALLBACK_REGEX.exec(rawText);
  if (!match) return { isCallback: false, items: [], body: rawText };
  const requestId = match[1]?.trim() || undefined;
  const items: Array<{
    childTitle: string;
    childSessionId: string;
    delegationId: string;
    matterTitle: string;
    status: string;
    rounds?: string;
  }> = [];
  for (const rawLine of match[2]!.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('- ')) continue;
    let childTitle = '';
    let childSessionId = '';
    let delegationId = '';
    let matterTitle = '';
    let status = '';
    let rounds: string | undefined;
    for (const seg of line.slice(2).split(' | ')) {
      if (seg.startsWith('child=')) childTitle = seg.slice(6);
      else if (seg.startsWith('sessionId=')) childSessionId = seg.slice(10);
      else if (seg.startsWith('delegationId=')) delegationId = seg.slice(13);
      else if (seg.startsWith('matter=')) matterTitle = seg.slice(7);
      else if (seg.startsWith('status=')) status = seg.slice(7);
      else if (seg.startsWith('rounds=')) rounds = seg.slice(7);
    }
    if (childSessionId) {
      items.push({ childTitle, childSessionId, delegationId, matterTitle, status, rounds });
    }
  }
  return {
    isCallback: items.length > 0,
    ...(requestId && { requestId }),
    items,
    body: rawText.slice(match[0].length).trim(),
  };
}

/**
 * Extract the deterministic `requestId` embedded in a leading `<pier-matter-events requestId="...">`
 * envelope (also tolerating an optional leading automatic-redirect notice line).
 */
export function extractCallbackEnvelopeRequestId(rawText: string): string | undefined {
  if (!rawText) return undefined;
  const normalized = rawText.replace(REDIRECT_NOTICE_PREFIX, '');
  if (!normalized.startsWith(CALLBACK_OPEN_PREFIX)) return undefined;
  const match = CALLBACK_REGEX.exec(normalized);
  return match?.[1]?.trim() || undefined;
}

const matterContextSchema = z
  .strictObject({
    dispatch: dispatchFacts.optional(),
    matterId: z.string().min(1).max(128).describe('目标事项分组 ID。'),
    role: z
      .enum(matterSessionRoles)
      .optional()
      .describe('角色：member（普通子会话）或 coordinator（主控会话）。'),
    contextMode: z
      .enum(matterContextModes)
      .optional()
      .describe('organize（仅归类，零注入）或 collaborate（开启事项协作上下文）。'),
    supervisorSessionId: z.string().min(1).max(200).optional().describe('可选上级主控会话 ID。'),
    goal: z.string().min(1).max(matterLimits.goalChars).optional().describe('委托子任务目标。'),
    acceptanceCriteria: z
      .string()
      .max(matterLimits.acceptanceChars)
      .optional()
      .describe('子任务验收标准。'),
    doneWhen: doneWhenInputArraySchema.optional().describe('可选结构化验收清单条目。'),
    stallTimeoutMs: z
      .number()
      .int()
      .min(0)
      .max(stallWatchdogLimits.maxTimeoutMs)
      .optional()
      .describe('可选无进展卡死巡检超时（毫秒，0 表示关闭）。'),
    maxAutoRounds: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxAutoRounds)
      .optional()
      .describe('自动推进打回上限（防死循环熔断）。'),
    coordinatorHintAddon: z
      .string()
      .trim()
      .min(1)
      .max(80)
      .optional()
      .describe('可选一次性模板主控补充提示（<= 80 字符）。'),
  })
  .optional();

export function readMatterContext(data?: Record<string, unknown>): CreateMatterContext | undefined {
  const value = data?.matters;
  if (
    value &&
    typeof value === 'object' &&
    'mode' in value &&
    (value.mode === 'auto' || value.mode === 'standalone' || value.mode === 'organize')
  )
    return;
  const result = matterContextSchema.safeParse(data?.matters);
  if (!result.success) throw new PierError('invalid_request', 'Invalid pluginData.matters', 400);
  return result.data;
}
