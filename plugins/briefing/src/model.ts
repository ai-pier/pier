import { getDefaultTimezone } from './cron-schedule.ts';
import {
  DEFAULT_COORDINATOR_SCOPE,
  normalizeCoordinatorScope,
  type BriefingAvailableGroup,
  type BriefingCoordinatorScope,
} from './coordinator-scope.ts';

import {
  briefingLimits,
  type BriefingBucket,
  type BriefingDigestStatus,
  type BriefingDigestTrigger,
  type BriefingItemStatus,
  type BriefingPriority,
  type BriefingQueueItemStatus,
  type BriefingSource,
  type BriefingTriageStatus,
} from './model-schemas.ts';

export * from './coordinator-scope.ts';
export * from './inbox-rules.ts';
export * from './model-schemas.ts';

export const GLOBAL_COORDINATOR_ID = '';

export function buildDefaultBriefingPrompt(allowAutoReply = false): string {
  if (!allowAutoReply) {
    return [
      '你是用户的「会话收件箱智能分拣助手（Session Inbox Triage Supervisor）」，负责对命中规则的来源会话新回复进行精准分拣，最大程度减少用户的干扰与阅读成本。',
      '核心原则（默认严格保守、绝不越权）：',
      '1. 严格仅分类、严禁自动代回原会话！你不得调用任何向原会话发消息的动作。',
      '2. 对批次中每一条 messageId 必须给出明确分类（不可遗漏）：',
      '   - action_needed（需要用户处理）：来源会话在等拍板、缺关键输入、遇到阻塞/异常需要用户决定。请提炼 2-3 个可直接点选回复原会话的建议文案（suggestedOptions）。',
      '   - review（待过目）：来源会话汇报阶段性完成、交付结果或重要进展，无需立即操作但值得用户过目。',
      '   - filtered（已过滤）：纯例行过程播报、重复确认或策略记忆声明可忽略的消息，归入静音区不占红点。',
      '3. 优先调用 MCP 工具 briefing_triage_apply 提交本批次全部分类结果；若无法调用工具，则在回复末尾输出一个 ```json 代码块（包含 decisions 数组）。',
    ].join('\n');
  }
  return [
    '你是用户的「会话收件箱智能分拣助手（Session Inbox Triage Supervisor）」，负责对命中规则的来源会话新回复进行精准分拣，最大程度减少用户的干扰与阅读成本。',
    '核心原则（默认严格保守、绝不越权）：',
    '1. 仅当系统明确标注 allowAutoReply=true 且「策略记忆」明确授权某类低风险例行回复时，才允许代回原会话并归入 auto_handled；其余一律只分类不代回。',
    '2. 对批次中每一条 messageId 必须给出明确分类（不可遗漏）：',
    '   - action_needed（需要用户处理）：来源会话在等拍板、缺关键输入、遇到阻塞/异常需要用户决定。请提炼 2-3 个可直接点选回复原会话的建议文案（suggestedOptions）。',
    '   - review（待过目）：来源会话汇报阶段性完成、交付结果或重要进展，无需立即操作但值得用户过目。',
    '   - filtered（已过滤）：纯例行过程播报、重复确认或策略记忆声明可忽略的消息，归入静音区不占红点。',
    '   - auto_handled（已代办）：仅在明确授权自动代回并完成代回后使用，同时给出审计说明。',
    '3. 优先调用 MCP 工具 briefing_triage_apply 提交本批次全部分类结果；若无法调用工具，则在回复末尾输出一个 ```json 代码块（包含 decisions 与可选 autoHandled）。',
  ].join('\n');
}

export const DEFAULT_BRIEFING_PROMPT = buildDefaultBriefingPrompt(false);

export function bucketToPriority(bucket: BriefingBucket, isFailed = false): BriefingPriority {
  if (bucket === 'action_needed') return isFailed ? 'failed' : 'urgent';
  if (bucket === 'review') return 'review';
  return 'digest';
}

export function priorityToBucket(priority: BriefingPriority): BriefingBucket {
  if (priority === 'urgent' || priority === 'failed') return 'action_needed';
  if (priority === 'review') return 'review';
  return 'filtered';
}

export interface BriefingItem {
  id: string;
  ownerId: string;
  coordinatorId?: string;
  dedupeKey: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  turnId?: string;
  source: BriefingSource;
  bucket: BriefingBucket;
  priority: BriefingPriority;
  reason: string;
  title: string;
  summary: string;
  rawText?: string;
  triageStatus: BriefingTriageStatus;
  triageReason?: string;
  matchedRuleId?: string;
  triageError?: string;
  suggestedOptions: string[];
  recommendedAction?: string;
  status: BriefingItemStatus;
  snoozedUntil?: string;
  resolvedAt?: string;
  resolvedBy?: string;
  lastRequestId?: string;
  activeSince?: string;
  eventCursor?: number;
  metadata?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingTriageQueueEntry {
  id: string;
  seq: number;
  ownerId: string;
  coordinatorId: string;
  itemId: string;
  sessionId: string;
  turnId: string;
  status: BriefingQueueItemStatus;
  availableAt: string;
  enqueuedAt: string;
  batchId?: string;
  dispatchRequestId?: string;
  attempts: number;
  lastError?: string;
  updatedAt: string;
}

export interface BriefingQueueSnapshot {
  state: 'idle' | 'debouncing' | 'triaging' | 'unbound' | 'error';
  queuedCount: number;
  processingCount: number;
  failedCount: number;
  nextFlushAt?: string;
  debounceSeconds: number;
  maxWaitSeconds: number;
  maxBatchSize: number;
  lastBatchId?: string;
  lastError?: string;
}

export interface BriefingWatermark {
  ownerId: string;
  coordinatorId: string;
  sessionId: string;
  lastProcessedTurnId: string;
  lastEventAt: string;
  updatedAt: string;
}

export interface BriefingBufferEntry {
  id: string;
  ownerId: string;
  coordinatorId: string;
  sessionId: string;
  sessionTitle: string;
  groupId?: string;
  groupTitle?: string;
  turnId: string;
  excerpt: string;
  eventAt: string;
  consumedAt?: string;
  createdAt: string;
}

export interface BriefingMemoryEntry {
  id: string;
  ownerId: string;
  coordinatorId?: string;
  key: string;
  title: string;
  content: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingAuditRecord {
  id: string;
  ownerId: string;
  coordinatorId?: string;
  sessionId?: string;
  sessionTitle?: string;
  action: string;
  summary: string;
  requestId?: string;
  createdAt: string;
}

export interface BriefingConfig {
  ownerId: string;
  coordinatorId?: string;
  coordinatorSessionId?: string;
  deterministicOnly: boolean;
  debounceSeconds: number;
  maxWaitSeconds: number;
  maxBatchSize: number;
  allowAutoReply: boolean;
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  customCron?: string;
  timezone: string;
  notifyDigestEnabled: boolean;
  defaultPrompt: string;
  updatedAt: string;
}

export interface BriefingCoordinator {
  id: string;
  ownerId: string;
  name: string;
  enabled: boolean;
  scope: BriefingCoordinatorScope;
  scopeCorrupted?: boolean;
  coordinatorSessionId?: string;
  deterministicOnly: boolean;
  defaultPrompt: string;
  debounceSeconds: number;
  maxWaitSeconds: number;
  maxBatchSize: number;
  allowAutoReply: boolean;
  morningEnabled: boolean;
  morningTime: string;
  eveningEnabled: boolean;
  eveningTime: string;
  customCron?: string;
  timezone: string;
  notifyDigestEnabled: boolean;
  lastDigestAt?: string;
  lastDigestStatus: BriefingDigestStatus;
  lastDigestError?: string;
  lastDigestErrorCode?: string;
  consecutiveFailures: number;
  createdAt: string;
  updatedAt: string;
}

export interface BriefingOwnerPrefs {
  ownerId: string;
  overviewEnabled: boolean;
  hintDismissedAt?: string;
  defaultCoordinatorId?: string;
  updatedAt: string;
}

export interface BriefingOnboardingHint {
  shouldShow: boolean;
  dismissed: boolean;
  dismissedAt?: string;
  waitingCount: number;
  waitingSessionCount: number;
  oldestWaitingMs: number;
  thresholdMs: number;
  reason?: 'attention_backlog_overdue';
}

export interface BriefingDigestState {
  ownerId: string;
  coordinatorId?: string;
  status: BriefingDigestStatus;
  lastRunAt?: string;
  lastSuccessAt?: string;
  lastTrigger?: BriefingDigestTrigger;
  lastError?: string;
  lastErrorCode?: string;
  consecutiveFailures: number;
  pendingBufferCount: number;
  nextScheduledAt?: string;
  updatedAt: string;
}

export interface BriefingCounts {
  actionNeeded: number;
  review: number;
  filtered: number;
  autoHandled: number;
  done: number;
  pendingTriage: number;
  urgent: number;
  failed: number;
  digest: number;
  snoozed: number;
  actionable: number;
}

export interface BriefingCoordinatorSessionInfo {
  id: string;
  title: string;
  agent: string;
  activityState: string;
  available: boolean;
}

export interface BriefingCoordinatorSummary extends BriefingCoordinator {
  digest: BriefingDigestState;
  queue: BriefingQueueSnapshot;
  counts: BriefingCounts;
  coordinatorSession?: BriefingCoordinatorSessionInfo;
}

export interface BriefingStatusSnapshot {
  ownerId: string;
  overviewEnabled: boolean;
  counts: BriefingCounts;
  deterministicCounts: BriefingCounts;
  config: BriefingConfig;
  digest: BriefingDigestState;
  queue: BriefingQueueSnapshot;
  coordinatorSession?: BriefingCoordinatorSessionInfo;
  activeCoordinatorId?: string;
  defaultCoordinatorId?: string;
  coordinators: BriefingCoordinatorSummary[];
  onboardingHint: BriefingOnboardingHint;
  availableGroups: BriefingAvailableGroup[];
  hasTopologyProvider?: boolean;
  defaultPromptTemplate: string;
}

export function createEmptyBriefingCounts(): BriefingCounts {
  return {
    actionNeeded: 0,
    review: 0,
    filtered: 0,
    autoHandled: 0,
    done: 0,
    pendingTriage: 0,
    urgent: 0,
    failed: 0,
    digest: 0,
    snoozed: 0,
    actionable: 0,
  };
}

export function createDefaultQueueSnapshot(
  opts?: Partial<Pick<BriefingCoordinator, 'debounceSeconds' | 'maxWaitSeconds' | 'maxBatchSize'>>,
): BriefingQueueSnapshot {
  return {
    state: 'idle',
    queuedCount: 0,
    processingCount: 0,
    failedCount: 0,
    debounceSeconds: opts?.debounceSeconds ?? briefingLimits.defaultDebounceSeconds,
    maxWaitSeconds: opts?.maxWaitSeconds ?? briefingLimits.defaultMaxWaitSeconds,
    maxBatchSize: opts?.maxBatchSize ?? briefingLimits.defaultMaxBatchSize,
  };
}

export function createDefaultBriefingConfig(
  ownerId: string,
  nowIso: string,
  options?: { deterministicOnly?: boolean },
): BriefingConfig {
  return {
    ownerId,
    deterministicOnly: options?.deterministicOnly ?? false,
    debounceSeconds: briefingLimits.defaultDebounceSeconds,
    maxWaitSeconds: briefingLimits.defaultMaxWaitSeconds,
    maxBatchSize: briefingLimits.defaultMaxBatchSize,
    allowAutoReply: false,
    morningEnabled: false,
    morningTime: briefingLimits.defaultMorningTime,
    eveningEnabled: false,
    eveningTime: briefingLimits.defaultEveningTime,
    timezone: getDefaultTimezone(),
    notifyDigestEnabled: false,
    defaultPrompt: DEFAULT_BRIEFING_PROMPT,
    updatedAt: nowIso,
  };
}

export function createDefaultBriefingCoordinator(input: {
  id: string;
  ownerId: string;
  name?: string;
  enabled?: boolean;
  scope?: BriefingCoordinatorScope;
  nowIso: string;
}): BriefingCoordinator {
  return {
    id: input.id,
    ownerId: input.ownerId,
    name: input.name?.trim() || '全局总控',
    enabled: input.enabled ?? true,
    scope: normalizeCoordinatorScope(input.scope ?? DEFAULT_COORDINATOR_SCOPE),
    deterministicOnly: false,
    defaultPrompt: DEFAULT_BRIEFING_PROMPT,
    debounceSeconds: briefingLimits.defaultDebounceSeconds,
    maxWaitSeconds: briefingLimits.defaultMaxWaitSeconds,
    maxBatchSize: briefingLimits.defaultMaxBatchSize,
    allowAutoReply: false,
    morningEnabled: false,
    morningTime: briefingLimits.defaultMorningTime,
    eveningEnabled: false,
    eveningTime: briefingLimits.defaultEveningTime,
    timezone: getDefaultTimezone(),
    notifyDigestEnabled: false,
    lastDigestStatus: 'idle',
    consecutiveFailures: 0,
    createdAt: input.nowIso,
    updatedAt: input.nowIso,
  };
}

export function coordinatorToBriefingConfig(coord: BriefingCoordinator): BriefingConfig {
  return {
    ownerId: coord.ownerId,
    coordinatorId: coord.id,
    ...(coord.coordinatorSessionId && { coordinatorSessionId: coord.coordinatorSessionId }),
    deterministicOnly: coord.deterministicOnly,
    debounceSeconds: coord.debounceSeconds,
    maxWaitSeconds: coord.maxWaitSeconds,
    maxBatchSize: coord.maxBatchSize,
    allowAutoReply: coord.allowAutoReply,
    morningEnabled: coord.morningEnabled,
    morningTime: coord.morningTime,
    eveningEnabled: coord.eveningEnabled,
    eveningTime: coord.eveningTime,
    ...(coord.customCron && { customCron: coord.customCron }),
    timezone: coord.timezone,
    notifyDigestEnabled: coord.notifyDigestEnabled,
    defaultPrompt: coord.defaultPrompt,
    updatedAt: coord.updatedAt,
  };
}

export function createDefaultDigestState(
  ownerId: string,
  nowIso: string,
  coordinatorId?: string,
): BriefingDigestState {
  return {
    ownerId,
    ...(coordinatorId && { coordinatorId }),
    status: 'idle',
    consecutiveFailures: 0,
    pendingBufferCount: 0,
    updatedAt: nowIso,
  };
}

export function truncateUtf8(input: string, maxBytes: number): string {
  const normalized = input.replace(/\r\n/g, '\n').trim();
  if (!normalized) return '';
  const buf = Buffer.from(normalized, 'utf8');
  if (buf.byteLength <= maxBytes) return normalized;
  let end = maxBytes;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8').trimEnd() + '…';
}
