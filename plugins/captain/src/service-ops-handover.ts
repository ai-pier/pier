import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type Receipt } from '@ai-pier/core';
import type { CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import type {
  CaptainMatterOpsInput,
  CaptainOpsCallerContext,
  OpsAclContext,
} from './schemas-ops.ts';
import {
  assertHealthyHandoverDetail,
  buildHandoverOutcome,
  buildReplacementSessionPayload,
  deterministicHandoverUuid,
  mergeHandoverNotes,
  type HandoverQuietWindowReport,
  type HandoverSessionQuietCheck,
  type MattersContextView,
  type MattersHandoverResponse,
  type ReplacementHandoverContext,
  type WorkspaceDeviceInfo,
} from './schemas-ops-handover.ts';
import type { CaptainService } from './service.ts';
import {
  clearPendingDistillMarker,
  evaluateQuietWindow,
  runPreHandoverDistillation,
} from './service-ops-handover-guard.ts';

export type HandoverLeadInput = Extract<CaptainMatterOpsInput, { action: 'handover_lead' }>;

export interface HandoverOpsCtx {
  service: CaptainService;
  caller: CaptainOpsCallerContext;
  acl: OpsAclContext;
}

export interface HandoverOpsDeps {
  assertScopeAllows(
    captain: CaptainInstance,
    matterId: string,
    ancestors: readonly string[],
    message: string,
  ): void;
  assertMatterAccessible(
    ctx: HandoverOpsCtx,
    matterId: string,
  ): Promise<{
    matterTitle: string;
    ancestorIds: readonly string[];
    matterCtx?: MattersContextView;
  }>;
  assertHttpSession(
    ctx: HandoverOpsCtx,
    action: 'read' | 'reply',
    sessionId: string,
  ): Promise<void>;
  readSessionDetail(ctx: HandoverOpsCtx, sessionId: string, turns: number): Promise<Detail>;
  requestAuto<T>(
    ctx: HandoverOpsCtx,
    method: 'GET' | 'POST',
    url: string,
    payload?: object,
  ): Promise<T>;
  recordOpsAudit(
    ctx: HandoverOpsCtx,
    matterId: string,
    matterTitle: string,
    title: string,
    summary: string,
    sessionId?: string,
    basis?: string,
  ): Promise<string>;
}

function selectTargetDeviceForReplacement(params: {
  devices: readonly WorkspaceDeviceInfo[];
  requestedDeviceId?: string;
  workspaceId: string;
}): { deviceId: string; device?: WorkspaceDeviceInfo; resolvedFromLocalAlias: boolean } {
  const raw = params.requestedDeviceId?.trim();
  const isLocalAlias = !raw || raw.toLowerCase() === 'local';
  if (!isLocalAlias) {
    return {
      deviceId: raw,
      device: params.devices.find((d) => d.id === raw),
      resolvedFromLocalAlias: false,
    };
  }
  const localDevice =
    params.devices.find((d) => d.local === true) ??
    params.devices.find((d) => d.role === 'center') ??
    params.devices.find((d) => d.id === params.workspaceId) ??
    params.devices.find((d) => d.online !== false) ??
    params.devices[0];
  if (!localDevice) {
    throw new PierError('device_unavailable', '未找到可用于创建替代主控会话的在线设备。', 503);
  }
  return { deviceId: localDevice.id, device: localDevice, resolvedFromLocalAlias: true };
}

function buildPierMcpUnavailableError(params: {
  requestedAgent: string;
  deviceId: string;
  availableCreationAgents?: readonly string[];
}): PierError {
  const available = [...(params.availableCreationAgents ?? [])];
  const recommendedAgent = available.includes('agy') ? 'agy' : (available[0] ?? 'agy');
  const availableHint =
    available.length > 0
      ? `；目标设备（${params.deviceId}）支持 Pier MCP 的运行时：${available.join(', ')}`
      : '';
  const isAgyApp = params.requestedAgent === 'agy-app';
  const message = isAgyApp
    ? `agy-app 不支持在新会话中接入 Pier MCP，无法创建事项替代主控。请改用 ${recommendedAgent}${recommendedAgent === 'agy' ? '（Agy CLI）' : ''}${availableHint}。`
    : `运行时 ${params.requestedAgent} 在设备 ${params.deviceId} 上不支持接入 Pier MCP，无法创建事项替代主控。建议改用 ${recommendedAgent}${recommendedAgent === 'agy' ? '（Agy CLI）' : ''}${availableHint}。`;
  return new PierError('pier_mcp_unavailable', message, 409, undefined, {
    requestedAgent: params.requestedAgent,
    deviceId: params.deviceId,
    recommendedAgent,
    availableCreationAgents: available,
  });
}

function resolveReplacementAgent(params: {
  explicitAgent?: string;
  originLeadAgent?: string;
  captainAgent: string;
  deviceId: string;
  creationAgents?: readonly string[];
}): { resolvedAgent: string; agentFallbackReason?: string } {
  const available = params.creationAgents;
  if (params.explicitAgent) {
    if (params.explicitAgent === 'agy-app') {
      throw buildPierMcpUnavailableError({
        requestedAgent: params.explicitAgent,
        deviceId: params.deviceId,
        availableCreationAgents: available,
      });
    }
    return { resolvedAgent: params.explicitAgent };
  }
  const inherited = params.originLeadAgent ?? params.captainAgent;
  if (available !== undefined) {
    if (inherited !== 'agy-app' && available.includes(inherited)) {
      return { resolvedAgent: inherited };
    }
    if (available.includes('agy')) {
      return {
        resolvedAgent: 'agy',
        agentFallbackReason:
          inherited === 'agy-app'
            ? 'agy_app_mcp_unsupported_mapped_to_agy'
            : `inherited_agent_${inherited}_unavailable_mapped_to_agy`,
      };
    }
    if (available.length > 0) {
      return {
        resolvedAgent: available[0]!,
        agentFallbackReason:
          inherited === 'agy-app'
            ? `agy_app_mcp_unsupported_fallback_to_${available[0]!}`
            : `inherited_agent_${inherited}_unavailable_fallback_to_${available[0]!}`,
      };
    }
    throw buildPierMcpUnavailableError({
      requestedAgent: inherited,
      deviceId: params.deviceId,
      availableCreationAgents: available,
    });
  }
  if (inherited === 'agy-app') {
    return { resolvedAgent: 'agy', agentFallbackReason: 'agy_app_mcp_unsupported_mapped_to_agy' };
  }
  return { resolvedAgent: inherited };
}

function resolveReplacementCwd(params: {
  repCwd?: string;
  captain: CaptainInstance;
  primaryOrigin?: HandoverSessionQuietCheck;
  targetDeviceId: string;
  resolvedFromLocalAlias: boolean;
}): string {
  if (params.repCwd) return params.repCwd;
  if (params.primaryOrigin?.cwd) {
    const originDeviceId = params.primaryOrigin.deviceId;
    const sameDevice =
      (originDeviceId !== undefined && originDeviceId === params.targetDeviceId) ||
      (originDeviceId === undefined && params.resolvedFromLocalAlias);
    if (sameDevice) return params.primaryOrigin.cwd;
  }
  return params.captain.cwd;
}

async function validateExistingTargetSession(
  ctx: HandoverOpsCtx,
  deps: HandoverOpsDeps,
  toSessionId: string,
): Promise<void> {
  const { captain } = ctx.caller;
  const captainSessions = new Set(await ctx.service.store.listAllCaptainSessionIds());
  if (captain.sessionId) captainSessions.add(captain.sessionId);
  if (captainSessions.has(toSessionId)) {
    throw new PierError('cannot_handover_to_captain', '禁止将事项主控交接给船长自身会话。', 409);
  }
  if ((await ctx.service.host.readSessionProtection?.(toSessionId))?.preventGrouping) {
    throw new PierError('session_group_protected', '目标会话受防分组保护，禁止作为事项主控。', 409);
  }
  const targetTopo = ctx.acl.topology.get(toSessionId);
  if (targetTopo?.groupId) {
    deps.assertScopeAllows(
      captain,
      targetTopo.groupId,
      targetTopo.ancestorGroupIds ?? [],
      '目标接任会话所属事项已被隔离或超出船长作用域。',
    );
  }
  await deps.assertHttpSession(ctx, 'reply', toSessionId);
  assertHealthyHandoverDetail(await deps.readSessionDetail(ctx, toSessionId, 4));
}

async function createReplacementTargetSession(params: {
  ctx: HandoverOpsCtx;
  deps: HandoverOpsDeps;
  matterTitle: string;
  input: HandoverLeadInput;
  requestId: string;
  quietWindow: HandoverQuietWindowReport;
  handoverContext?: ReplacementHandoverContext;
}): Promise<{
  sessionId: string;
  resolvedDeviceId: string;
  resolvedAgent: string;
  agentFallbackReason?: string;
}> {
  const { ctx, deps, matterTitle, input, requestId, quietWindow, handoverContext } = params;
  const rep = input.createReplacement;
  if (!rep) {
    throw new PierError('invalid_request', '必须指定 toSessionId 或 createReplacement。', 400);
  }

  const devRes = await deps.requestAuto<{ devices?: WorkspaceDeviceInfo[] }>(
    ctx,
    'GET',
    '/api/workspace/devices',
  );
  const devices = devRes.devices ?? [];
  const { deviceId, device, resolvedFromLocalAlias } = selectTargetDeviceForReplacement({
    devices,
    requestedDeviceId: rep.deviceId,
    workspaceId: ctx.service.host.workspace().id,
  });

  const primaryOrigin = quietWindow.sessions[0];
  const { resolvedAgent, agentFallbackReason } = resolveReplacementAgent({
    explicitAgent: rep.agent,
    originLeadAgent: primaryOrigin?.agent,
    captainAgent: ctx.caller.captain.agent,
    deviceId,
    creationAgents: device?.creationAgents,
  });

  const cwd = resolveReplacementCwd({
    repCwd: rep.cwd,
    captain: ctx.caller.captain,
    primaryOrigin,
    targetDeviceId: deviceId,
    resolvedFromLocalAlias,
  });

  // P1-7: Bind replacement creation idempotency deterministically to outer handover requestId
  // and inspect durable operation records before issuing POST /api/workspace/sessions.
  const createRequestId = deterministicHandoverUuid(
    `captain-handover-lead-create:${requestId}:${input.matterId}`,
  );
  const host = ctx.service.host;
  if (typeof host.readOperation === 'function') {
    const existingOp = await host.readOperation(createRequestId);
    if (existingOp?.state === 'completed' && existingOp.receipt?.sessionId) {
      return {
        sessionId: existingOp.receipt.sessionId,
        resolvedDeviceId: deviceId,
        resolvedAgent,
        ...(agentFallbackReason && { agentFallbackReason }),
      };
    }
    if (existingOp?.state === 'unknown' || existingOp?.state === 'submitted') {
      throw new PierError(
        'delivery_unknown',
        existingOp.error?.message || '替代主控会话创建结果尚未确认，已拒绝重复创建。',
        502,
      );
    }
    if (
      existingOp?.state === 'failed' &&
      existingOp.error &&
      existingOp.error.code !== 'delivery_unknown'
    ) {
      if (existingOp.error.code === 'pier_mcp_unavailable') {
        throw buildPierMcpUnavailableError({
          requestedAgent: resolvedAgent,
          deviceId,
          availableCreationAgents: device?.creationAgents,
        });
      }
      throw new PierError(
        existingOp.error.code || 'replacement_session_create_failed',
        existingOp.error.message || '创建替代主控会话失败。',
        existingOp.error.status ?? 500,
      );
    }
  }
  const existingCreatedSessionId = host.readCreatedSessionId?.(createRequestId);
  if (existingCreatedSessionId) {
    return {
      sessionId: existingCreatedSessionId,
      resolvedDeviceId: deviceId,
      resolvedAgent,
      ...(agentFallbackReason && { agentFallbackReason }),
    };
  }

  let receipt: Receipt;
  try {
    receipt = await deps.requestAuto<Receipt>(
      ctx,
      'POST',
      '/api/workspace/sessions',
      buildReplacementSessionPayload({
        deviceId,
        agent: resolvedAgent,
        cwd,
        matterTitle,
        requestId: createRequestId,
        rep,
        handoverContext,
      }),
    );
  } catch (error) {
    if (error instanceof PierError && error.code === 'pier_mcp_unavailable') {
      throw buildPierMcpUnavailableError({
        requestedAgent: resolvedAgent,
        deviceId,
        availableCreationAgents: device?.creationAgents,
      });
    }
    throw error;
  }

  const createdSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(createRequestId);
  if (!createdSessionId) {
    throw new PierError(
      'replacement_session_create_failed',
      '创建替代主控会话未返回 sessionId。',
      502,
    );
  }
  return {
    sessionId: createdSessionId,
    resolvedDeviceId: deviceId,
    resolvedAgent,
    ...(agentFallbackReason && { agentFallbackReason }),
  };
}

export async function runHandoverLead(
  ctx: HandoverOpsCtx,
  input: HandoverLeadInput,
  deps: HandoverOpsDeps,
): Promise<Record<string, unknown>> {
  const requestId = input.requestId ?? randomUUID();
  const cleanAuthBasis = sanitizeProjectionText(input.authorizationBasis, 300, '');
  if (cleanAuthBasis.length < 4) {
    throw new PierError('authorization_required', '主控交接必须提供授权依据或熔断说明。', 400);
  }
  if (ctx.service.host.workspace().sessionGroupingPluginId !== 'matters') {
    throw new PierError('matters_unavailable', '事项底座未启用，无法执行原子主控交接。', 503);
  }

  const { matterTitle, matterCtx } = await deps.assertMatterAccessible(ctx, input.matterId);
  if (matterCtx?.matter.status === 'archived') {
    throw new PierError('matter_archived', '目标事项已归档，禁止执行主控交接。', 409);
  }

  if (input.toSessionId) {
    await validateExistingTargetSession(ctx, deps, input.toSessionId);
  }

  const { report: quietWindow, memoryWatermark } = await evaluateQuietWindow(
    ctx,
    deps,
    input,
    matterCtx,
  );

  const distillOutcome = await runPreHandoverDistillation({
    ctx,
    deps,
    input,
    matterTitle,
    matterCtx,
    quietWindow,
    memoryWatermark,
  });
  if (distillOutcome.asyncRequested) {
    return distillOutcome.asyncRequested;
  }
  const preDistill =
    input.preDistill && input.preDistill !== 'skip' ? distillOutcome.report : undefined;

  const note = mergeHandoverNotes({
    authorizationBasis: cleanAuthBasis,
    summary: input.summary,
    note: input.note,
    quietWindow,
    preDistill,
  });

  const shouldMergeIncomingIntoReplacement =
    Boolean(input.createReplacement) && input.notify !== false;
  let handoverContextForReplacement: ReplacementHandoverContext | undefined;
  if (shouldMergeIncomingIntoReplacement) {
    const latestCtx =
      preDistill?.status === 'completed'
        ? await deps.requestAuto<MattersContextView>(
            ctx,
            'GET',
            `/api/matters/${encodeURIComponent(input.matterId)}`,
          )
        : matterCtx;
    const activeDelegations = (latestCtx?.delegations ?? []).filter(
      (d) => d.matterId === input.matterId && d.status !== 'completed' && d.status !== 'cancelled',
    );
    handoverContextForReplacement = {
      matterId: input.matterId,
      matterTitle,
      authorizationBasis: cleanAuthBasis,
      mergedNote: note,
      demotedCoordinatorIds: quietWindow.checkedSessionIds,
      activeDelegations,
      memoryKeys: (latestCtx?.memory?.own ?? []).map((m) => m.key),
    };
  }

  let targetSessionId: string;
  let resolvedDeviceId: string | undefined;
  let resolvedAgent: string | undefined;
  let agentFallbackReason: string | undefined;

  if (input.toSessionId) {
    targetSessionId = input.toSessionId;
  } else {
    const created = await createReplacementTargetSession({
      ctx,
      deps,
      matterTitle,
      input,
      requestId,
      quietWindow,
      handoverContext: handoverContextForReplacement,
    });
    targetSessionId = created.sessionId;
    resolvedDeviceId = created.resolvedDeviceId;
    resolvedAgent = created.resolvedAgent;
    agentFallbackReason = created.agentFallbackReason;
  }

  const handoverUrl = `/api/matters/${encodeURIComponent(input.matterId)}/handover`;
  const handover = await deps.requestAuto<MattersHandoverResponse>(ctx, 'POST', handoverUrl, {
    toSessionId: targetSessionId,
    ...(input.fromSessionId && { fromSessionId: input.fromSessionId }),
    note,
    notify: input.notify ?? true,
    ...(shouldMergeIncomingIntoReplacement && { notifyIncoming: false }),
    askBrief: input.askBrief ?? false,
    requestId,
  });

  await clearPendingDistillMarker(ctx, input.matterId);

  const auditFragments = [
    `新主控 ${handover.toSessionId}`,
    `降级旧主控 ${handover.demotedCoordinatorIds.length} 个`,
    `移交托管 ${handover.transferredDelegations.length} 条`,
    `安静窗口=${quietWindow.status}`,
    ...(preDistill ? [`前置蒸馏=${preDistill.status}`] : []),
    ...(shouldMergeIncomingIntoReplacement ? ['首轮已合并交接元数据'] : []),
    ...(agentFallbackReason ? [`运行时映射=${resolvedAgent}(${agentFallbackReason})`] : []),
    `依据：${cleanAuthBasis}`,
  ];
  const auditEntryId = await deps.recordOpsAudit(
    ctx,
    input.matterId,
    matterTitle,
    `已完成事项主控交接：${matterTitle}`,
    `${auditFragments.join('，')}。`,
    handover.toSessionId,
    cleanAuthBasis,
  );

  return buildHandoverOutcome({
    handover,
    createdReplacement: Boolean(input.createReplacement),
    incomingNotificationMerged: shouldMergeIncomingIntoReplacement,
    authorizationBasis: cleanAuthBasis,
    requestId,
    auditEntryId,
    quietWindow,
    preDistill,
    resolvedDeviceId,
    resolvedAgent,
    agentFallbackReason,
  });
}
