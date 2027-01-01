import { PierError, type Agent, type ReplySettings } from '@ai-pier/core';
import type { PierPluginServerHost, SessionSuccessionTargetOverride } from '@ai-pier/core/plugin';
import type { CaptainChannelOverride, CaptainGeneration, CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import { deterministicHandoverUuid } from './schemas-ops-handover.ts';
import type {
  CaptainSelfHandoverInput,
  CaptainSelfHandoverResult,
} from './schemas-self-handover.ts';
import type { CaptainStore } from './store/contract.ts';

export {
  assertCaptainQuietWindow,
  evaluateCaptainQuietWindow,
  type CaptainQuietWindowAssessment,
} from './self-handover-quiet-window.ts';

export const MAX_HANDOVER_BRIEF_CHARS = 3200;
const MAX_BRIEF_INBOX_ITEMS = 12;
const MAX_BRIEF_ROUTES = 6;
const MAX_BRIEF_POLICIES = 10;
export const CAPTAIN_PRE_DELIVERY_STALE_MS = 60_000;

const inProcessActiveHandovers = new Set<string>();

function activeHandoverKey(captainId: string, generation: number): string {
  return `${captainId}:${generation}`;
}

export function isCaptainGenerationInProcessActive(captainId: string, generation: number): boolean {
  return inProcessActiveHandovers.has(activeHandoverKey(captainId, generation));
}

export function markCaptainGenerationInProcess(captainId: string, generation: number): () => void {
  const key = activeHandoverKey(captainId, generation);
  inProcessActiveHandovers.add(key);
  return () => {
    inProcessActiveHandovers.delete(key);
  };
}

export function isStalePreDeliveryGeneration(
  generation: CaptainGeneration,
  nowMs = Date.now(),
): boolean {
  if (generation.state !== 'starting' || generation.sessionId) return false;
  const updatedMs = Date.parse(generation.updatedAt || generation.createdAt);
  if (!Number.isFinite(updatedMs)) return false;
  return nowMs - updatedMs >= CAPTAIN_PRE_DELIVERY_STALE_MS;
}

export interface ResolvedCaptainChannel {
  agent: Agent;
  provider?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  cwd: string;
  persistedOverride: CaptainChannelOverride;
  mappedFromAgyApp: boolean;
}

export interface BuiltHandoverBrief {
  text?: string;
  briefChars: number;
  pendingInboxCount: number;
  activeRoutesCount: number;
  policyCount: number;
  triagePolicyCount: number;
  hasContext: boolean;
}

export function cleanOptionalText(value: string | null | undefined): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed || undefined;
}

async function isAgyAppMcpSupported(host: PierPluginServerHost): Promise<boolean> {
  try {
    const caps = await host.creationCapabilities?.('agy-app');
    return caps?.pierMcp === true;
  } catch (error) {
    console.warn(
      '[pier.captain] Failed to probe agy-app MCP capability:',
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

async function isLocalAgyAvailable(host: PierPluginServerHost): Promise<boolean> {
  try {
    const roots = host.listRuntimeRoots?.() ?? [];
    if (roots.some((r) => r.agent === 'agy')) return true;
    const caps = await host.creationCapabilities?.('agy');
    return caps?.pierMcp === true;
  } catch (error) {
    console.warn(
      '[pier.captain] Failed to probe local agy availability:',
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

export async function resolveCaptainNextChannel(
  host: PierPluginServerHost,
  captain: CaptainInstance,
  override?: SessionSuccessionTargetOverride,
  persisted?: CaptainChannelOverride,
): Promise<ResolvedCaptainChannel> {
  const explicitOverrideAgent = cleanOptionalText(override?.agent);
  const persistedAgent = cleanOptionalText(persisted?.agent);
  let agent = ((explicitOverrideAgent ?? persistedAgent) as Agent | undefined) ?? captain.agent;
  let mappedFromAgyApp = false;

  if (agent === 'agy-app' && !(await isAgyAppMcpSupported(host))) {
    if (explicitOverrideAgent === 'agy-app') {
      throw new PierError(
        'captain_agent_mcp_unsupported',
        'agy-app 不支持 Pier MCP，船长需要 read-write MCP 能力；建议改用 agy（或 codex / claude）。',
        400,
        undefined,
        { requestedAgent: 'agy-app', recommendedAgent: 'agy' },
      );
    }
    if (await isLocalAgyAvailable(host)) {
      agent = 'agy';
      mappedFromAgyApp = true;
    } else {
      throw new PierError(
        'captain_agent_mcp_unsupported',
        '当前船长运行时 agy-app 不支持 Pier MCP，且本机未检测到可用 agy 运行时；请显式指定支持 MCP 的 agent（推荐 agy / codex / claude）。',
        400,
        undefined,
        { requestedAgent: 'agy-app', recommendedAgent: 'agy' },
      );
    }
  }

  const switchingAgent = agent !== captain.agent;

  const hasExplicitProvider = override?.provider !== undefined || persisted?.provider !== undefined;
  const provider = hasExplicitProvider
    ? (cleanOptionalText(override?.provider) ?? cleanOptionalText(persisted?.provider))
    : switchingAgent
      ? undefined
      : captain.provider;
  const switchingProvider = provider !== captain.provider;

  const hasExplicitModel = override?.model !== undefined || persisted?.model !== undefined;
  const model = hasExplicitModel
    ? (cleanOptionalText(override?.model) ?? cleanOptionalText(persisted?.model))
    : switchingAgent || switchingProvider
      ? undefined
      : captain.model;
  const switchingModel = model !== captain.model;

  const hasExplicitEffort = override?.effort !== undefined || persisted?.effort !== undefined;
  const effort = hasExplicitEffort
    ? (cleanOptionalText(override?.effort) ?? cleanOptionalText(persisted?.effort))
    : switchingAgent || switchingProvider || switchingModel
      ? undefined
      : captain.effort;

  const hasExplicitPermissionMode =
    override?.permissionMode !== undefined || persisted?.permissionMode !== undefined;
  const permissionMode = hasExplicitPermissionMode
    ? (cleanOptionalText(override?.permissionMode) ?? cleanOptionalText(persisted?.permissionMode))
    : captain.permissionMode;

  const cwd = cleanOptionalText(override?.cwd) ?? cleanOptionalText(persisted?.cwd) ?? captain.cwd;

  const persistedOverride: CaptainChannelOverride = {
    agent,
    provider: provider ?? null,
    model: model ?? null,
    effort: effort ?? null,
    permissionMode: permissionMode ?? null,
    cwd,
  };

  return {
    agent,
    ...(provider && { provider }),
    ...(model && { model }),
    ...(effort && { effort }),
    ...(permissionMode && { permissionMode }),
    cwd,
    persistedOverride,
    mappedFromAgyApp,
  };
}

export function buildCreateSettings(channel: ResolvedCaptainChannel): ReplySettings | undefined {
  const settings: ReplySettings = {
    ...(channel.provider && { provider: channel.provider }),
    ...(channel.model && { model: channel.model }),
    ...(channel.effort && { effort: channel.effort }),
    ...(channel.permissionMode && { permissionMode: channel.permissionMode }),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

const NON_CREATION_OPERATION_KINDS = new Set(['approval', 'question', 'interrupt', 'fork']);

/**
 * Derives a deterministic operation UUID scoped strictly to a persisted
 * `(captainId, generation, requestId)` tuple so Captain handover can never
 * alias or adopt an unrelated global operation receipt.
 */
export function deriveCaptainGenerationCreateOperationId(
  captainId: string,
  generation: number,
  requestId: string,
): string {
  return deterministicHandoverUuid(
    `captain-generation-create:${captainId}:${generation}:${requestId}`,
  );
}

export async function resolveRecordedCreationSessionId(
  host: PierPluginServerHost,
  createOperationId: string,
): Promise<{
  sessionId?: string;
  turnId?: string;
  failedError?: PierError;
}> {
  const restrictedCreatedSessionId = host.readCreatedSessionId?.(createOperationId);
  if (typeof host.readOperation === 'function') {
    const op = await host.readOperation(createOperationId);
    if (op?.kind && NON_CREATION_OPERATION_KINDS.has(op.kind)) {
      return {
        failedError: new PierError(
          'captain_succession_identity_mismatch',
          '记录的操作类型与船长会话创建不匹配，已拒绝恢复绑定。',
          409,
        ),
      };
    }
    if (op?.state === 'completed' && op.receipt?.sessionId) {
      if (restrictedCreatedSessionId && restrictedCreatedSessionId !== op.receipt.sessionId) {
        return {
          failedError: new PierError(
            'captain_succession_identity_mismatch',
            '记录的创建回执会话与船长受限会话归属不一致，已拒绝绑定。',
            403,
          ),
        };
      }
      return { sessionId: op.receipt.sessionId, turnId: op.receipt.turnId };
    }
    if (op?.state === 'unknown' || op?.state === 'submitted') {
      return {
        failedError: new PierError(
          'delivery_unknown',
          op.error?.message || '船长接班会话创建结果尚未确认。',
          502,
        ),
      };
    }
    if (op?.state === 'failed' && op.error && op.error.code !== 'delivery_unknown') {
      return {
        failedError: new PierError(
          op.error.code || 'captain_succession_failed',
          op.error.message || '创建新一代船长会话失败。',
          op.error.status ?? 500,
        ),
      };
    }
  }
  if (restrictedCreatedSessionId) return { sessionId: restrictedCreatedSessionId };
  return {};
}

export async function assertRecoveredSessionOwnership(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  targetGeneration: number;
  sessionId: string;
}): Promise<void> {
  const { store, captain, targetGeneration, sessionId } = params;
  if (captain.generation < targetGeneration && captain.sessionId === sessionId) {
    throw new PierError(
      'captain_succession_identity_mismatch',
      '恢复的会话与当前旧代次船长会话相同，已拒绝绑定。',
      409,
    );
  }
  const existingOwnerCaptain = await store.getCaptainBySessionId(sessionId);
  if (existingOwnerCaptain && existingOwnerCaptain.id !== captain.id) {
    throw new PierError(
      'captain_succession_identity_mismatch',
      '恢复的会话已归属其他船长实例，已拒绝绑定。',
      403,
    );
  }
  const existingOwnerGen = await store.getGenerationBySessionId(sessionId);
  if (
    existingOwnerGen &&
    (existingOwnerGen.captainId !== captain.id || existingOwnerGen.generation !== targetGeneration)
  ) {
    throw new PierError(
      'captain_succession_identity_mismatch',
      '恢复的会话已归属其他船长代次，已拒绝绑定。',
      409,
    );
  }
}

export async function authorizeHttpHandoverRoute(params: {
  host: PierPluginServerHost;
  req: unknown;
  targetOverride?: SessionSuccessionTargetOverride;
  channel: ResolvedCaptainChannel;
}): Promise<void> {
  const { host, req, targetOverride, channel } = params;
  const principal = host.getRequestPrincipal(req);
  if (principal?.role === 'user') {
    throw new PierError('device_access_denied', '无权在汇总中心本机新建船长会话。', 403);
  }
  const explicitCwd = cleanOptionalText(targetOverride?.cwd);
  if (explicitCwd && typeof host.authorizeDirectory === 'function') {
    host.authorizeDirectory(explicitCwd);
  }
  if (typeof host.assertDispatchRouteAllowed === 'function') {
    await host.assertDispatchRouteAllowed(req, {
      agent: channel.agent,
      cwd: channel.cwd,
      ...(channel.provider && { provider: channel.provider }),
      ...(channel.model && { model: channel.model }),
    });
  }
}

export async function buildCommittedReplayFromGeneration(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  generation: CaptainGeneration;
  fromSessionId?: string;
  requestId: string;
  selfInitiated: boolean;
  forced: boolean;
}): Promise<CaptainSelfHandoverResult> {
  const { store, captain, generation, requestId, selfInitiated, forced } = params;
  const effectiveTarget =
    generation.state === 'active'
      ? generation.sessionId!
      : (captain.sessionId ?? generation.sessionId!);
  const prevGenNum = Math.max(1, generation.generation - 1);
  let resolvedFromSessionId = params.fromSessionId ?? null;
  if (!resolvedFromSessionId) {
    const gens = await store.listGenerations(captain.id);
    const prevGen = gens.find((g) => g.generation === prevGenNum);
    resolvedFromSessionId = prevGen?.sessionId ?? null;
  }
  return buildReplayedResult({
    captain,
    fromSessionId: resolvedFromSessionId,
    toSessionId: effectiveTarget,
    fromGeneration: prevGenNum,
    toGeneration: generation.generation,
    requestId,
    selfInitiated,
    forced,
  });
}

export async function buildCaptainHandoverBrief(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  targetGeneration: number;
  summary?: string;
  note?: string;
  reason?: string;
}): Promise<BuiltHandoverBrief> {
  const { store, captain, targetGeneration } = params;
  const [activeInbox, recentRoutes, policies, triagePolicies] = await Promise.all([
    store.listInboxItems({
      captainId: captain.id,
      ownerId: captain.ownerId,
      states: ['open', 'delegated', 'snoozed'],
      limit: 200,
    }),
    store.listRoutes({ captainId: captain.id, limit: MAX_BRIEF_ROUTES }),
    store.listPolicies(captain.id),
    store.listTriagePolicies({
      ownerSubject: captain.ownerId,
      captainId: captain.id,
      includeGlobal: true,
    }),
  ]);

  const cleanSummary = sanitizeProjectionText(params.summary, 400, '');
  const cleanNote = sanitizeProjectionText(params.note, 500, '');
  const cleanReason = sanitizeProjectionText(params.reason, 200, '');

  const lines: string[] = [
    `[船长无损换代交接 · ${sanitizeProjectionText(captain.name, 48, captain.id)} · Gen ${captain.generation} → Gen ${targetGeneration}]`,
  ];

  if (cleanReason) lines.push(`交接原因：${cleanReason}`);
  if (cleanSummary) lines.push(`交接摘要：${cleanSummary}`);
  if (cleanNote) lines.push(`补充说明：${cleanNote}`);

  const scopeLabel =
    captain.scope.kind === 'all' ? 'all' : `groups(${captain.scope.groupIds?.length ?? 0})`;
  lines.push(
    `作用域概要：scope=${scopeLabel}，静音事项=${captain.scope.excludeGroupIds.length}，隔离事项=${captain.scope.isolatedGroupIds.length}`,
  );

  if (activeInbox.length > 0) {
    lines.push(`待处理收件箱（共 ${activeInbox.length} 条，请优先跟进）：`);
    const shown = activeInbox.slice(0, MAX_BRIEF_INBOX_ITEMS);
    for (const item of shown) {
      const matter = sanitizeProjectionText(item.matterTitle, 40, item.matterId);
      const body = sanitizeProjectionText(item.question || item.summary, 96, '待确认');
      lines.push(`- [${item.state}] ${item.id} | ${matter} | v${item.version} | ${body}`);
    }
    if (activeInbox.length > shown.length) {
      lines.push(
        `- …另有 ${activeInbox.length - shown.length} 条未展开，请调用 captain_inbox_list 查看完整清单。`,
      );
    }
  } else {
    lines.push('待处理收件箱：0 条。');
  }

  if (recentRoutes.length > 0) {
    lines.push(`近期路由（最近 ${recentRoutes.length} 条）：`);
    for (const route of recentRoutes) {
      const target = sanitizeProjectionText(
        route.receipt?.label || route.targetMatterId || route.intentRef,
        64,
        route.action,
      );
      lines.push(`- [${route.state}] ${route.action} -> ${target}`);
    }
  }

  if (policies.length > 0) {
    const shownPolicies = policies.slice(0, MAX_BRIEF_POLICIES);
    const items = shownPolicies
      .map((p) => {
        const k = sanitizeProjectionText(p.key, 48, 'policy');
        const v = sanitizeProjectionText(p.value, 80, '');
        return v ? `${k}=${v}` : k;
      })
      .join('；');
    const extra =
      policies.length > shownPolicies.length
        ? `（另有 ${policies.length - shownPolicies.length} 条）`
        : '';
    lines.push(`偏好记忆（${policies.length} 条）：${items}${extra}`);
  }
  lines.push(`分诊策略计数：${triagePolicies.length} 条。`);

  let joined = lines.join('\n');
  if (joined.length > MAX_HANDOVER_BRIEF_CHARS) {
    const suffix =
      '\n…（交接摘要已按上限裁剪，请按需调用 captain_inbox_list / captain_matters_overview 查全量）';
    joined = joined.slice(0, Math.max(0, MAX_HANDOVER_BRIEF_CHARS - suffix.length)) + suffix;
  }

  const hasContext = Boolean(
    cleanSummary ||
    cleanNote ||
    cleanReason ||
    activeInbox.length > 0 ||
    recentRoutes.length > 0 ||
    policies.length > 0 ||
    triagePolicies.length > 0,
  );

  return {
    text: joined,
    briefChars: joined.length,
    pendingInboxCount: activeInbox.length,
    activeRoutesCount: recentRoutes.length,
    policyCount: policies.length,
    triagePolicyCount: triagePolicies.length,
    hasContext,
  };
}

export function extractTargetOverride(
  input?: CaptainSelfHandoverInput,
  explicitOverride?: SessionSuccessionTargetOverride,
): SessionSuccessionTargetOverride | undefined {
  if (explicitOverride) return explicitOverride;
  if (!input) return undefined;
  const override: SessionSuccessionTargetOverride = {
    ...(input.agent !== undefined && { agent: input.agent }),
    ...(input.provider !== undefined && { provider: input.provider }),
    ...(input.model !== undefined && { model: input.model }),
    ...(input.effort !== undefined && { effort: input.effort }),
    ...(input.permissionMode !== undefined && { permissionMode: input.permissionMode }),
    ...(input.cwd !== undefined && { cwd: input.cwd }),
  };
  return Object.keys(override).length > 0 ? override : undefined;
}

export function buildReplayedResult(params: {
  captain: CaptainInstance;
  fromSessionId: string | null;
  toSessionId: string;
  fromGeneration: number;
  toGeneration: number;
  requestId: string;
  selfInitiated: boolean;
  forced: boolean;
}): CaptainSelfHandoverResult {
  return {
    ok: true,
    captainId: params.captain.id,
    captain: params.captain,
    fromSessionId: params.fromSessionId,
    toSessionId: params.toSessionId,
    fromGeneration: params.fromGeneration,
    toGeneration: params.toGeneration,
    requestId: params.requestId,
    selfInitiated: params.selfInitiated,
    forced: params.forced,
    replayed: true,
    briefIncluded: false,
    briefChars: 0,
    pendingInboxCount: 0,
    activeRoutesCount: 0,
    policyCount: 0,
    triagePolicyCount: 0,
  };
}
