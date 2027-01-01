import { z } from 'zod';
import {
  PierError,
  agentIdPattern,
  extractLastTurnFailure,
  isAbnormalReadOnlyAccess,
  providerIdPattern,
  sanitizeTurnFailure,
  type Activity,
  type Detail,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type { PluginSubject, SessionTopologyInfo } from '@ai-pier/core/plugin';
import { extractAssistantTextForTurn } from './collector-host-reads.ts';
import type { CaptainInboxItem, CaptainInstance, CaptainTriagePolicy } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainDecisionSourceKind } from './triage-model.ts';

export const CAPTAIN_SOURCE_KINDS: readonly CaptainDecisionSourceKind[] = [
  'approval',
  'input',
  'escalation',
  'failed',
  'triage',
];

export const captainTriagePolicyPatternKindSchema = z.enum([
  'matter',
  'category',
  'keyword',
  'source_kind',
]);

export const captainTriagePolicyActionSchema = z.enum(['digest', 'ignore', 'decision']);

export const captainSessionDiagnoseInputSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(200),
  turns: z.number().int().min(1).max(20).optional(),
});

export const captainReplacementSessionSchema = z.strictObject({
  agent: z.string().regex(agentIdPattern).optional(),
  cwd: z.string().trim().min(1).max(4096).optional(),
  deviceId: z.string().trim().min(1).max(128).optional(),
  provider: z.string().regex(providerIdPattern).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  title: z.string().trim().min(1).max(160).optional(),
  prompt: z.string().trim().min(1).max(4000).optional(),
});

const pauseRetriesFields = {
  action: z.literal('pause_retries'),
  matterId: z.string().trim().min(1).max(128),
  sessionId: z.string().trim().min(1).max(200).optional(),
  durationMinutes: z.number().int().min(1).max(10_080).optional(),
  until: z.string().trim().min(1).max(64).optional(),
  reason: z.string().trim().min(1).max(500).optional(),
  muteMatter: z.boolean().optional(),
};

const notifyParentFields = {
  action: z.literal('notify_parent'),
  matterId: z.string().trim().min(1).max(128),
  childSessionId: z.string().trim().min(1).max(200).optional(),
  summary: z.string().trim().min(1).max(1000).optional(),
  requestId: z.string().uuid().optional(),
};

const handoverLeadFields = {
  action: z.literal('handover_lead'),
  matterId: z.string().trim().min(1).max(128),
  authorizationBasis: z.string().trim().min(4).max(500),
  toSessionId: z.string().trim().min(1).max(200).optional(),
  fromSessionId: z.string().trim().min(1).max(200).optional(),
  createReplacement: captainReplacementSessionSchema.optional(),
  note: z.string().trim().min(1).max(1500).optional(),
  notify: z.boolean().optional(),
  askBrief: z.boolean().optional(),
  requestId: z.string().uuid().optional(),
};

function refineMatterOps(
  data: {
    action: 'pause_retries' | 'notify_parent' | 'handover_lead';
    toSessionId?: string;
    createReplacement?: unknown;
  },
  ctx: z.RefinementCtx,
): void {
  if (
    data.action === 'handover_lead' &&
    Boolean(data.toSessionId) === Boolean(data.createReplacement)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'handover_lead requires exactly one of toSessionId or createReplacement.',
    });
  }
}

export const captainMatterOpsInputSchema = z
  .discriminatedUnion('action', [
    z.strictObject(pauseRetriesFields),
    z.strictObject(notifyParentFields),
    z.strictObject(handoverLeadFields),
  ])
  .superRefine(refineMatterOps);

export const captainMatterOpsRestBodySchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      ...pauseRetriesFields,
      captainId: z.string().trim().min(1).max(64).optional(),
    }),
    z.strictObject({
      ...notifyParentFields,
      captainId: z.string().trim().min(1).max(64).optional(),
    }),
    z.strictObject({
      ...handoverLeadFields,
      captainId: z.string().trim().min(1).max(64).optional(),
    }),
  ])
  .superRefine(refineMatterOps);

function refinePolicyPattern(
  data: { patternKind: string; patternValue: string },
  ctx: z.RefinementCtx,
): void {
  if (
    data.patternKind === 'source_kind' &&
    !(CAPTAIN_SOURCE_KINDS as readonly string[]).includes(data.patternValue)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `source_kind patternValue must be one of: ${CAPTAIN_SOURCE_KINDS.join(', ')}.`,
    });
  }
}

export const captainPolicyManageInputSchema = z
  .discriminatedUnion('action', [
    z.strictObject({
      action: z.literal('list'),
      matterId: z.string().trim().min(1).max(128).optional(),
      includeGlobal: z.boolean().optional(),
    }),
    z.strictObject({
      action: z.literal('add'),
      patternKind: captainTriagePolicyPatternKindSchema,
      patternValue: z.string().trim().min(1).max(200),
      policyAction: captainTriagePolicyActionSchema,
      matterId: z.string().trim().min(1).max(128).optional(),
      scope: z.enum(['captain', 'global']).default('captain'),
      note: z.string().trim().min(1).max(500).optional(),
    }),
    z.strictObject({
      action: z.literal('remove'),
      policyId: z.string().trim().min(1).max(128),
    }),
    z.strictObject({
      action: z.literal('mute'),
      matterId: z.string().trim().min(1).max(128),
    }),
    z.strictObject({
      action: z.literal('unmute'),
      matterId: z.string().trim().min(1).max(128),
    }),
  ])
  .superRefine((data, ctx) => {
    if (data.action === 'add') refinePolicyPattern(data, ctx);
  });

export const captainOpsPolicyAddRestBodySchema = z
  .strictObject({
    captainId: z.string().trim().min(1).max(64).optional(),
    patternKind: captainTriagePolicyPatternKindSchema,
    patternValue: z.string().trim().min(1).max(200),
    action: captainTriagePolicyActionSchema,
    matterId: z.string().trim().min(1).max(128).optional(),
    scope: z.enum(['captain', 'global']).default('captain'),
    note: z.string().trim().min(1).max(500).optional(),
  })
  .superRefine(refinePolicyPattern);

export const captainOpsPolicyDeleteBodySchema = z.strictObject({
  policyId: z.string().trim().min(1).max(128),
  captainId: z.string().trim().min(1).max(64).optional(),
});

export const captainOpsMuteRestBodySchema = z.strictObject({
  captainId: z.string().trim().min(1).max(64).optional(),
  matterId: z.string().trim().min(1).max(128),
  mode: z.enum(['mute', 'unmute']),
});

export type CaptainSessionDiagnoseInput = z.infer<typeof captainSessionDiagnoseInputSchema>;
export type CaptainReplacementSessionInput = z.infer<typeof captainReplacementSessionSchema>;
export type CaptainMatterOpsInput = z.infer<typeof captainMatterOpsInputSchema>;
export type CaptainMatterOpsRestBody = z.infer<typeof captainMatterOpsRestBodySchema>;
export type CaptainPolicyManageInput = z.infer<typeof captainPolicyManageInputSchema>;
export type CaptainOpsPolicyAddRestBody = z.infer<typeof captainOpsPolicyAddRestBodySchema>;
export type CaptainOpsMuteRestBody = z.infer<typeof captainOpsMuteRestBodySchema>;

export interface CaptainSessionDiagnoseFailedTurn {
  turnId: string;
  status: string;
  startedAt?: string;
  completedAt?: string;
}

export interface CaptainSessionBloatHint {
  level: 'normal' | 'elevated' | 'high';
  recommendHandover: boolean;
  messageCount: number;
  recentTurnCount: number;
  hasMoreHistory: boolean;
  reason?: string;
}

export interface CaptainSessionDiagnoseReport {
  sessionId: string;
  title: string;
  agent: string;
  matterId: string | null;
  matterTitle: string | null;
  parentMatterId: string | null;
  activityState: Activity['state'];
  activeTool: string | null;
  lastFailure: SessionTurnFailure | null;
  recentTurnCount: number;
  consecutiveFailureCount: number;
  recentFailedTurns: CaptainSessionDiagnoseFailedTurn[];
  lastVisibleAssistantSummary: string | null;
  messageCount: number;
  bloatHint: CaptainSessionBloatHint;
}

export interface CaptainOpsCallerContext {
  captain: CaptainInstance;
  subject: PluginSubject;
  req?: unknown;
}

export interface MattersContextView {
  matter: { id: string; title: string; parentId?: string | null; status: string };
  ancestors: Array<{ id: string; parentId?: string | null; title: string }>;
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

export function resolvePauseSnoozeUntil(until?: string, durationMinutes?: number): string {
  if (until) {
    const parsedMs = Date.parse(until);
    if (!Number.isFinite(parsedMs)) {
      throw new Error('INVALID_SNOOZE_UNTIL');
    }
    return new Date(parsedMs).toISOString();
  }
  return new Date(Date.now() + (durationMinutes ?? 60) * 60_000).toISOString();
}

export interface OpsAclContext {
  topologyAvailable: boolean;
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  authorizedMatterIds: ReadonlySet<string>;
  ancestorIdsByMatter: ReadonlyMap<string, readonly string[]>;
  matterTitleById: ReadonlyMap<string, string>;
}

export function buildOpsAclContext(
  topologyAvailable: boolean,
  topology: ReadonlyMap<string, SessionTopologyInfo>,
): OpsAclContext {
  const authorizedMatterIds = new Set<string>();
  const ancestorIdsByMatter = new Map<string, readonly string[]>();
  const matterTitleById = new Map<string, string>();
  for (const info of topology.values()) {
    if (!info.groupId) continue;
    authorizedMatterIds.add(info.groupId);
    if (info.ancestorGroupIds?.length && !ancestorIdsByMatter.has(info.groupId)) {
      ancestorIdsByMatter.set(info.groupId, info.ancestorGroupIds);
    }
    if (info.groupTitle && !matterTitleById.has(info.groupId)) {
      matterTitleById.set(info.groupId, info.groupTitle);
    }
  }
  return { topologyAvailable, topology, authorizedMatterIds, ancestorIdsByMatter, matterTitleById };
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

export function filterInScopePolicies(
  policies: readonly CaptainTriagePolicy[],
  captain: CaptainInstance,
  acl: OpsAclContext,
): CaptainTriagePolicy[] {
  return policies.filter((policy) => {
    if (!policy.matterId) return true;
    const decision = evaluateCaptainScope(
      captain.scope,
      policy.matterId,
      acl.ancestorIdsByMatter.get(policy.matterId) ?? [],
      captain.scopeCorrupted,
    );
    return !decision.isolated && decision.inScope;
  });
}

export function isTurnFailureInboxItem(item: CaptainInboxItem): boolean {
  return item.triageReason === 'l0_turn_failed' || item.sourceKind === 'failed';
}

export function buildReplacementSessionPayload(params: {
  deviceId: string;
  captain: CaptainInstance;
  matterTitle: string;
  requestId: string;
  rep: CaptainReplacementSessionInput;
}): Record<string, unknown> {
  const { deviceId, captain, matterTitle, requestId, rep } = params;
  return {
    deviceId,
    agent: rep.agent ?? captain.agent,
    cwd: rep.cwd ?? captain.cwd,
    text: rep.prompt ?? `作为事项「${matterTitle}」的新任主控会话就绪，等待交接卡与后续推进。`,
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
  authorizationBasis: string;
  requestId: string;
  auditEntryId: string;
}): Record<string, unknown> {
  const { handover, createdReplacement, authorizationBasis, requestId, auditEntryId } = params;
  return {
    ok: true,
    action: 'handover_lead',
    matterId: handover.matterId,
    toSessionId: handover.toSessionId,
    createdReplacement,
    demotedCoordinatorIds: handover.demotedCoordinatorIds,
    transferredDelegationCount: handover.transferredDelegations.length,
    reboundDirectoryCount: handover.reboundDirectoryIds.length,
    alreadySoleCoordinator: handover.alreadySoleCoordinator,
    notifications: handover.notifications,
    authorizationBasis,
    requestId,
    auditEntryId,
  };
}

export function buildPauseRetriesOutcome(params: {
  matterId: string;
  sessionId?: string;
  snoozeUntil: string;
  snoozedItemIds: string[];
  mutedMatter: boolean;
  policyKey: string;
  auditEntryId: string;
}): Record<string, unknown> {
  return {
    ok: true,
    action: 'pause_retries',
    matterId: params.matterId,
    ...(params.sessionId && { sessionId: params.sessionId }),
    snoozeUntil: params.snoozeUntil,
    snoozedItemIds: params.snoozedItemIds,
    snoozedCount: params.snoozedItemIds.length,
    mutedMatter: params.mutedMatter,
    policyKey: params.policyKey,
    auditEntryId: params.auditEntryId,
  };
}

function computeSessionBloatHint(
  messageCount: number,
  recentTurnCount: number,
  hasMoreHistory: boolean,
  consecutiveFailureCount: number,
  lastFailure: SessionTurnFailure | null,
): CaptainSessionBloatHint {
  const base = { messageCount, recentTurnCount, hasMoreHistory };
  if (lastFailure?.kind === 'context_overflow') {
    return { ...base, level: 'high', recommendHandover: true, reason: 'context_overflow_detected' };
  }
  if (messageCount >= 120 || (recentTurnCount >= 20 && hasMoreHistory)) {
    return { ...base, level: 'high', recommendHandover: true, reason: 'high_transcript_volume' };
  }
  if (consecutiveFailureCount >= 3) {
    return {
      ...base,
      level: 'high',
      recommendHandover: true,
      reason: 'repeated_consecutive_failures',
    };
  }
  if (messageCount >= 60 || recentTurnCount >= 15 || hasMoreHistory) {
    return {
      ...base,
      level: 'elevated',
      recommendHandover: false,
      reason: 'growing_transcript_volume',
    };
  }
  return { ...base, level: 'normal', recommendHandover: false };
}

export function buildSessionDiagnoseReport(
  detail: Detail,
  topo: SessionTopologyInfo | undefined,
): CaptainSessionDiagnoseReport {
  const turns = detail.turns ?? [];
  let consecutiveFailureCount = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    if (turns[i]?.status === 'failed') consecutiveFailureCount += 1;
    else break;
  }
  const rawFailure =
    detail.lastFailure ?? detail.session.lastFailure ?? extractLastTurnFailure(detail);
  const lastFailure = rawFailure
    ? {
        ...sanitizeTurnFailure(rawFailure),
        detail: sanitizeProjectionText(sanitizeTurnFailure(rawFailure).detail, 240, 'Turn failed'),
      }
    : null;
  if (
    consecutiveFailureCount === 0 &&
    turns.length === 0 &&
    (detail.session.activity.state === 'failed' || lastFailure !== null)
  ) {
    consecutiveFailureCount = 1;
  }

  const recentFailedTurns: CaptainSessionDiagnoseFailedTurn[] = turns
    .filter((t) => t.status === 'failed')
    .map((t) => ({
      turnId: t.id,
      status: t.status,
      ...(t.startedAt && { startedAt: t.startedAt }),
      ...(t.completedAt && { completedAt: t.completedAt }),
    }));
  const cleanSummary = sanitizeProjectionText(
    extractAssistantTextForTurn(detail.messages),
    400,
    '',
  );
  const messageCount = detail.messages.length;

  return {
    sessionId: detail.session.id,
    title: sanitizeProjectionText(
      detail.session.customTitle ?? detail.session.title,
      160,
      detail.session.id,
    ),
    agent: detail.session.agent,
    matterId: topo?.groupId ?? null,
    matterTitle: topo?.groupTitle
      ? sanitizeProjectionText(topo.groupTitle, 120, topo.groupId ?? '')
      : null,
    parentMatterId: topo?.ancestorGroupIds?.[0] ?? null,
    activityState: detail.session.activity.state,
    activeTool: detail.session.activity.activeTool ?? null,
    lastFailure,
    recentTurnCount: turns.length,
    consecutiveFailureCount,
    recentFailedTurns,
    lastVisibleAssistantSummary: cleanSummary || null,
    messageCount,
    bloatHint: computeSessionBloatHint(
      messageCount,
      turns.length,
      Boolean(detail.history?.before),
      consecutiveFailureCount,
      lastFailure,
    ),
  };
}

export function buildParentTakeoverBody(params: {
  matterId: string;
  matterTitle: string;
  childSessionId?: string;
  summary?: string;
}): string {
  const sanitizedSummary = sanitizeProjectionText(
    params.summary,
    500,
    '子事项主控出现异常，请父事项主控评估接管或恢复。',
  );
  return [
    '[子事项异常接管通知]',
    `- 子事项：${params.matterTitle}（matterId: ${params.matterId}）`,
    ...(params.childSessionId ? [`- 异常会话：${params.childSessionId}`] : []),
    `- 异常摘要：${sanitizedSummary}`,
    '- 说明：单向异常接管通知，请直接在父事项链路评估处理，切勿自动回传给船长。',
  ].join('\n');
}
