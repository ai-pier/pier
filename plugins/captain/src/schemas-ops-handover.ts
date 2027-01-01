import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  PierError,
  agentIdPattern,
  isAbnormalReadOnlyAccess,
  providerIdPattern,
  type Activity,
  type Detail,
} from '@ai-pier/core';
import { sanitizeProjectionText } from './redaction.ts';

export const HANDOVER_DISTILL_DEFAULT_TIMEOUT_MS = 30_000;
export const HANDOVER_DISTILL_MIN_TIMEOUT_MS = 100;
export const HANDOVER_DISTILL_MAX_TIMEOUT_MS = 180_000;
export const HANDOVER_DISTILL_MARKER_TTL_MS = 10 * 60_000;
export const MATTERS_HANDOVER_MAX_NOTE_CHARS = 2000;

export const handoverPreDistillModeSchema = z.enum(['skip', 'auto', 'request']);
export type HandoverPreDistillMode = z.infer<typeof handoverPreDistillModeSchema>;

export const captainReplacementSessionSchema = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  cwd: z.string().trim().min(1).max(4096).optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
});

export type CaptainReplacementSessionInput = z.infer<typeof captainReplacementSessionSchema>;

export const handoverLeadFields = {
  action: z.literal('handover_lead'),
  matterId: z.string().trim().min(1).max(128),
  authorizationBasis: z.string().trim().min(4).max(500),
  toSessionId: z.string().trim().min(1).max(200).optional(),
  fromSessionId: z.string().trim().min(1).max(200).optional(),
  createReplacement: captainReplacementSessionSchema.optional(),
  summary: z.string().trim().min(1).max(1000).optional(),
  note: z.string().trim().min(1).max(1500).optional(),
  notify: z.boolean().optional(),
  askBrief: z.boolean().optional(),
  force: z.boolean().optional(),
  preDistill: handoverPreDistillModeSchema.optional(),
  distillTimeoutMs: z
    .number()
    .int()
    .min(HANDOVER_DISTILL_MIN_TIMEOUT_MS)
    .max(HANDOVER_DISTILL_MAX_TIMEOUT_MS)
    .optional(),
  waitForDistill: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
};

export interface MattersContextMemberView {
  matterId: string;
  sessionId: string;
  role: string;
  workState?: string;
  agent?: string;
  deviceId?: string;
  cwd?: string;
  activity?: Activity;
}

export interface MattersContextDelegationView {
  id: string;
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  status: string;
  pendingCallback?: boolean;
}

export interface MattersContextOwnMemoryView {
  id?: string;
  key: string;
  title?: string;
  content?: string;
  updatedAt: string;
}

export interface MattersContextView {
  matter: { id: string; title: string; parentId?: string | null; status: string };
  ancestors: Array<{ id: string; parentId?: string | null; title: string }>;
  members?: MattersContextMemberView[];
  delegations?: MattersContextDelegationView[];
  memory?: {
    own?: MattersContextOwnMemoryView[];
  };
}

export interface MattersHandoverResponse {
  matterId: string;
  toSessionId: string;
  demotedCoordinatorIds: string[];
  transferredDelegations: Array<{ id: string }>;
  reboundDirectoryIds: string[];
  alreadySoleCoordinator: boolean;
  notifications: Array<{
    sessionId: string;
    role: 'from' | 'to';
    status: 'sent' | 'failed' | 'skipped';
    requestId?: string;
    errorCode?: string;
  }>;
}

export interface WorkspaceDeviceInfo {
  id: string;
  name?: string;
  role?: string;
  local?: boolean;
  online?: boolean;
  creationAgents?: string[];
  creationAgentLabels?: Record<string, string>;
}

export type HandoverSessionQuietClass = 'quiet' | 'failed_recovery' | 'blocked';

export interface HandoverSessionQuietCheck {
  sessionId: string;
  classification: HandoverSessionQuietClass;
  activityState: Activity['state'];
  activeTool: string | null;
  runningTurnCount: number;
  queuedCount: number;
  reasons: string[];
  agent?: string;
  cwd?: string;
  deviceId?: string;
}

export interface HandoverBlockingDelegation {
  delegationId: string;
  childSessionId: string;
  supervisorSessionId: string;
  status: string;
  pendingCallback: boolean;
}

export interface HandoverPendingDistillMarker {
  matterId: string;
  sessionIds: string[];
  requestIds: Record<string, string>;
  turnIds: Record<string, string>;
  baselineMemorySignature: string;
  requestedAt: string;
}

export interface HandoverQuietWindowReport {
  status: 'quiet' | 'failed_recovery' | 'forced';
  forced: boolean;
  checkedSessionIds: string[];
  sessions: HandoverSessionQuietCheck[];
  skippedChecks?: string[];
  blockingDelegations?: HandoverBlockingDelegation[];
}

export interface HandoverPreDistillReport {
  mode: HandoverPreDistillMode;
  status:
    | 'skipped'
    | 'skipped_unhealthy'
    | 'skipped_no_coordinator'
    | 'skipped_forced_busy'
    | 'requested'
    | 'completed'
    | 'timed_out_forced';
  sessionIds: string[];
  requestIds?: Record<string, string>;
  memoryUpdated?: boolean;
  baselineMemoryUpdatedAt?: string | null;
  currentMemoryUpdatedAt?: string | null;
  elapsedMs?: number;
  reason?: string;
}

export function isAsyncPreDistillOnly(data: {
  preDistill?: HandoverPreDistillMode;
  waitForDistill?: boolean;
}): boolean {
  return (
    data.preDistill === 'request' || (data.preDistill === 'auto' && data.waitForDistill === false)
  );
}

export function deterministicHandoverUuid(seed: string): string {
  const bytes = createHash('sha256').update(seed).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function assertHealthyHandoverDetail(detail: Detail): void {
  if (detail.session.archived) {
    throw new PierError('target_session_archived', '目标接任会话已归档，禁止交接。', 409);
  }
  if (
    detail.session.activity.state === 'failed' ||
    detail.turns?.at(-1)?.status === 'failed' ||
    Boolean(detail.lastFailure ?? detail.session.lastFailure) ||
    isAbnormalReadOnlyAccess(detail.access)
  ) {
    throw new PierError(
      'target_session_unhealthy',
      '目标接任会话处于异常或不可写状态，禁止交接。',
      409,
    );
  }
}

export function classifyCoordinatorQuietWindow(
  detail: Detail,
  pendingDistillTurnId?: string,
  memoryAdvancedSinceDistill = false,
): HandoverSessionQuietCheck {
  const sessionId = detail.session.id;
  const activityState = detail.session.activity.state;
  const activeTool = detail.session.activity.activeTool ?? null;
  const turns = detail.turns ?? [];
  const runningTurnCount = turns.filter((t) => t.status === 'running').length;
  const queuedCount = Math.max(
    detail.session.activity.queuedCount ?? 0,
    detail.queuedMessages?.length ?? 0,
  );
  const pendingApprovals = detail.approvals?.length ?? 0;
  const pendingQuestions = detail.pendingQuestions?.length ?? 0;
  const lastFailure = detail.lastFailure ?? detail.session.lastFailure ?? null;
  const latestTurnFailed = turns.at(-1)?.status === 'failed';
  const abnormalReadOnly = isAbnormalReadOnlyAccess(detail.access);

  const meta = {
    sessionId,
    activityState,
    activeTool,
    runningTurnCount,
    queuedCount,
    agent: detail.session.agent,
    cwd: detail.session.cwd,
    ...(detail.session.device?.id && { deviceId: detail.session.device.id }),
  };

  if (detail.session.archived) {
    return { ...meta, classification: 'failed_recovery', reasons: ['session_archived'] };
  }
  if (activityState === 'failed') {
    return { ...meta, classification: 'failed_recovery', reasons: ['activity_failed'] };
  }

  const blockingReasons: string[] = [];
  if (activityState === 'running') blockingReasons.push('activity_running');
  if (activityState === 'waiting-approval' || pendingApprovals > 0) {
    blockingReasons.push('waiting_approval');
  }
  if (activityState === 'waiting-input' || pendingQuestions > 0) {
    blockingReasons.push('waiting_input');
  }
  if (activeTool) blockingReasons.push(`active_tool:${activeTool}`);
  if (runningTurnCount > 0) blockingReasons.push(`running_turns:${runningTurnCount}`);
  if (queuedCount > 0) blockingReasons.push(`queued_messages:${queuedCount}`);

  if (blockingReasons.length > 0) {
    return { ...meta, classification: 'blocked', reasons: blockingReasons };
  }

  if (abnormalReadOnly) {
    return {
      ...meta,
      classification: 'failed_recovery',
      reasons: [
        `abnormal_read_only:${detail.access.mode === 'read-only' ? (detail.access.reasonCode ?? 'read_only') : 'read_only'}`,
      ],
    };
  }
  if (lastFailure?.kind === 'context_overflow') {
    return { ...meta, classification: 'failed_recovery', reasons: ['context_overflow'] };
  }
  if (latestTurnFailed || (turns.length === 0 && Boolean(lastFailure))) {
    return {
      ...meta,
      classification: 'failed_recovery',
      reasons: [lastFailure?.kind ? `last_failure:${lastFailure.kind}` : 'last_turn_failed'],
    };
  }
  if (activityState === 'unknown') {
    return { ...meta, classification: 'blocked', reasons: ['activity_unknown'] };
  }
  if (activityState === 'interrupted') {
    return { ...meta, classification: 'failed_recovery', reasons: ['activity_interrupted'] };
  }

  if (pendingDistillTurnId && !memoryAdvancedSinceDistill) {
    const matched = turns.find((t) => t.id === pendingDistillTurnId);
    if (!matched || matched.status !== 'completed') {
      return { ...meta, classification: 'blocked', reasons: ['pre_distill_in_progress'] };
    }
  }

  return { ...meta, classification: 'quiet', reasons: ['idle'] };
}

export function computeOwnMemoryWatermark(own?: readonly MattersContextOwnMemoryView[]): {
  signature: string;
  latestUpdatedAt: string | null;
} {
  if (!own || own.length === 0) {
    return { signature: 'empty', latestUpdatedAt: null };
  }
  const sorted = [...own].sort((a, b) => a.key.localeCompare(b.key));
  let latestUpdatedAt: string | null = null;
  const parts: string[] = [];
  for (const item of sorted) {
    if (!latestUpdatedAt || item.updatedAt > latestUpdatedAt) {
      latestUpdatedAt = item.updatedAt;
    }
    const contentHash =
      item.content !== undefined
        ? createHash('sha256').update(item.content).digest('hex').slice(0, 12)
        : '';
    parts.push(`${item.key}@${item.updatedAt}:${contentHash}`);
  }
  return { signature: parts.join('|'), latestUpdatedAt };
}

export function buildPreDistillPrompt(params: {
  matterId: string;
  matterTitle: string;
  summary?: string;
}): string {
  const cleanSummary = params.summary ? sanitizeProjectionText(params.summary, 240, '') : '';
  return [
    '[主控换班前置记忆蒸馏指令]',
    `- 目标事项：${params.matterTitle}（matterId: ${params.matterId}）`,
    ...(cleanSummary ? [`- 换班背景：${cleanSummary}`] : []),
    '- 请立即将当前会话中尚未沉淀的最新现场写入本事项共享记忆（调用 `matter_memory_upsert`），聚焦：',
    '  1. 最新验证现场与关键结论（含 commit / 测试状态）；',
    '  2. 在途子委托、隔离 worktree 路径与分支状态；',
    '  3. 未决风险、阻塞项与待拍板决策。',
    '- 写完共享记忆后请立即简短回复「前置蒸馏已完成」结束本轮。',
    '- 严格禁止在本轮顺手派发新子任务、修改业务代码或启动新的长耗时构建。',
  ].join('\n');
}

export function mergeHandoverNotes(params: {
  authorizationBasis: string;
  summary?: string;
  note?: string;
  quietWindow: HandoverQuietWindowReport;
  preDistill?: HandoverPreDistillReport;
}): string {
  const cleanSummary = params.summary ? sanitizeProjectionText(params.summary, 600, '') : '';
  const cleanNote = params.note ? sanitizeProjectionText(params.note, 800, '') : '';
  const lines = [`[授权依据] ${params.authorizationBasis}`];
  if (cleanSummary && cleanNote && cleanSummary !== cleanNote) {
    lines.push(`[交接摘要] ${cleanSummary}`);
    lines.push(cleanNote);
  } else if (cleanSummary) {
    lines.push(`[交接摘要] ${cleanSummary}`);
  } else if (cleanNote) {
    lines.push(cleanNote);
  }
  if (params.quietWindow.forced && params.quietWindow.skippedChecks?.length) {
    lines.push(`[强制交接] 已跳过安静窗口守卫：${params.quietWindow.skippedChecks.join(', ')}`);
  }
  if (params.preDistill?.status === 'timed_out_forced') {
    lines.push(`[强制交接] 前置蒸馏未完成仍强制放行（${params.preDistill.reason ?? 'timeout'}）`);
  }
  const combined = lines.join('\n');
  if (combined.length <= MATTERS_HANDOVER_MAX_NOTE_CHARS) return combined;
  return `${combined.slice(0, MATTERS_HANDOVER_MAX_NOTE_CHARS - 1)}…`;
}

export interface ReplacementHandoverContext {
  matterId: string;
  matterTitle: string;
  authorizationBasis: string;
  mergedNote: string;
  demotedCoordinatorIds: readonly string[];
  activeDelegations: readonly MattersContextDelegationView[];
  memoryKeys: readonly string[];
}

export function buildReplacementInitialText(params: {
  matterTitle: string;
  prompt?: string;
  handoverContext?: ReplacementHandoverContext;
}): string {
  const { matterTitle, prompt, handoverContext } = params;
  if (!handoverContext) {
    return prompt ?? `作为事项「${matterTitle}」的新任主控会话就绪，等待交接卡与后续推进。`;
  }
  const activeLines = handoverContext.activeDelegations.slice(0, 5).map((d) => {
    const cb = d.pendingCallback ? ', pendingCallback=true' : '';
    return `  * ${d.id}（status=${d.status}${cb}, child=${d.childSessionId}）`;
  });
  const extraCount = handoverContext.activeDelegations.length - activeLines.length;
  const delegationOverview =
    handoverContext.activeDelegations.length === 0
      ? '当前无活跃在途托管单（按需调用 matter_context / matter_delegations 核对）。'
      : `共 ${handoverContext.activeDelegations.length} 条活跃托管单（切班后将自动转交本会话接管，按需调用 matter_delegations 查看详情）：\n${activeLines.join('\n')}${extraCount > 0 ? `\n  * 其余 ${extraCount} 条请通过 matter_delegations 查看` : ''}`;
  const memKeys = handoverContext.memoryKeys.slice(0, 12);
  const memoryLine =
    memKeys.length > 0
      ? `- 共享记忆索引：${memKeys.join(', ')}${handoverContext.memoryKeys.length > memKeys.length ? ` 等共 ${handoverContext.memoryKeys.length} 条` : ''}（请按需调用 matter_context 深读）`
      : '- 共享记忆索引：暂无自有记忆（按需调用 matter_context 查看继承记忆）';
  const compactBlock = [
    '[事项主控交接元数据（已合并至首轮）]',
    `- 事项：${handoverContext.matterTitle}（matterId: ${handoverContext.matterId}）`,
    `- 授权依据：${handoverContext.authorizationBasis}`,
    `- 待降级原主控：${handoverContext.demotedCoordinatorIds.join(', ') || '无'}`,
    `- 活跃托管概览：${delegationOverview}`,
    memoryLine,
    `- 交接说明：\n${handoverContext.mergedNote}`,
    '- 提示：本首轮已携带完整交接元数据，随后事项主控权将原子绑定至本会话，不会再追加第二条重复交接卡。',
  ].join('\n');

  const leadPart = prompt
    ? `${prompt.trim()}\n\n${compactBlock}`
    : `作为事项「${matterTitle}」的新任主控会话就绪，请结合下方交接元数据接管后续推进。\n\n${compactBlock}`;
  return leadPart.length <= 7500 ? leadPart : `${leadPart.slice(0, 7499)}…`;
}

export function buildReplacementSessionPayload(params: {
  deviceId: string;
  agent: string;
  cwd: string;
  matterTitle: string;
  requestId: string;
  rep: CaptainReplacementSessionInput;
  handoverContext?: ReplacementHandoverContext;
}): Record<string, unknown> {
  const { deviceId, agent, cwd, matterTitle, requestId, rep, handoverContext } = params;
  return {
    deviceId,
    agent,
    cwd,
    text: buildReplacementInitialText({
      matterTitle,
      prompt: rep.prompt,
      handoverContext,
    }),
    requestId,
    pierMcp: 'read-write',
    ...(rep.title && { title: rep.title }),
    ...((rep.provider || rep.model) && {
      settings: {
        ...(rep.provider && { provider: rep.provider }),
        ...(rep.model && { model: rep.model }),
      },
    }),
  };
}

export function buildHandoverOutcome(params: {
  handover: MattersHandoverResponse;
  createdReplacement: boolean;
  incomingNotificationMerged?: boolean;
  authorizationBasis: string;
  requestId: string;
  auditEntryId: string;
  quietWindow: HandoverQuietWindowReport;
  preDistill?: HandoverPreDistillReport;
  resolvedDeviceId?: string;
  resolvedAgent?: string;
  agentFallbackReason?: string;
}): Record<string, unknown> {
  const {
    handover,
    createdReplacement,
    incomingNotificationMerged,
    authorizationBasis,
    requestId,
    auditEntryId,
    quietWindow,
    preDistill,
    resolvedDeviceId,
    resolvedAgent,
    agentFallbackReason,
  } = params;
  return {
    ok: true,
    action: 'handover_lead',
    matterId: handover.matterId,
    toSessionId: handover.toSessionId,
    createdReplacement,
    ...(incomingNotificationMerged && { incomingNotificationMerged: true }),
    ...(resolvedDeviceId && { resolvedDeviceId }),
    ...(resolvedAgent && { resolvedAgent }),
    ...(agentFallbackReason && { agentFallbackReason }),
    demotedCoordinatorIds: handover.demotedCoordinatorIds,
    transferredDelegationCount: handover.transferredDelegations.length,
    reboundDirectoryCount: handover.reboundDirectoryIds.length,
    alreadySoleCoordinator: handover.alreadySoleCoordinator,
    notifications: handover.notifications,
    quietWindow,
    ...(preDistill && { preDistill }),
    authorizationBasis,
    requestId,
    auditEntryId,
  };
}
