import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type Receipt } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  assertHealthyHandoverDetail,
  buildHandoverOutcome,
  buildOpsAclContext,
  buildParentTakeoverBody,
  buildPauseRetriesOutcome,
  buildReplacementSessionPayload,
  buildSessionDiagnoseReport,
  filterInScopePolicies,
  isTurnFailureInboxItem,
  resolvePauseSnoozeUntil,
  type CaptainMatterOpsInput,
  type CaptainOpsCallerContext,
  type CaptainPolicyManageInput,
  type CaptainSessionDiagnoseInput,
  type CaptainSessionDiagnoseReport,
  type MattersContextView,
  type MattersHandoverResponse,
  type OpsAclContext,
} from './schemas-ops.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainService } from './service.ts';

interface OpsRunCtx {
  service: CaptainService;
  caller: CaptainOpsCallerContext;
  acl: OpsAclContext;
}

function assertScopeAllows(
  captain: CaptainInstance,
  matterId: string,
  ancestors: readonly string[],
  message: string,
): void {
  const decision = evaluateCaptainScope(captain.scope, matterId, ancestors, captain.scopeCorrupted);
  if (decision.isolated || !decision.inScope) throw new PierError('matter_isolated', message, 403);
}

async function createOpsCtx(
  service: CaptainService,
  caller: CaptainOpsCallerContext,
): Promise<OpsRunCtx> {
  if (caller.captain.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，已拒绝操作。', 409);
  }
  if (typeof service.host.readSessionTopology !== 'function') {
    return { service, caller, acl: buildOpsAclContext(false, new Map()) };
  }
  let topology: ReadonlyMap<string, SessionTopologyInfo> = new Map();
  try {
    topology = await service.host.readSessionTopology(
      caller.req !== undefined
        ? { request: caller.req }
        : { principal: { id: caller.subject.id, role: caller.subject.role } },
    );
  } catch (error) {
    console.warn(
      '[pier.captain] Ops topology lookup failed; failing closed:',
      error instanceof Error ? error.message : String(error),
    );
  }
  return { service, caller, acl: buildOpsAclContext(true, topology) };
}

async function requestAuto<T>(
  ctx: OpsRunCtx,
  method: 'GET' | 'POST',
  url: string,
  payload?: object,
): Promise<T> {
  return ctx.service.host.requestAs<T>(ctx.caller.subject, {
    origin: 'automation',
    method,
    url,
    ...(payload !== undefined && { payload }),
  });
}

async function readSessionDetail(
  ctx: OpsRunCtx,
  sessionId: string,
  turns: number,
): Promise<Detail> {
  try {
    const url = `/api/sessions/${encodeURIComponent(sessionId)}?turns=${turns}`;
    return await requestAuto<Detail>(ctx, 'GET', url);
  } catch (error) {
    if (error instanceof PierError && error.status === 403) {
      throw new PierError('session_access_denied', '无权读取该会话详情。', 403);
    }
    if (error instanceof PierError && error.status === 404) {
      throw new PierError('session_not_found', '未找到指定的会话。', 404);
    }
    throw error;
  }
}

async function assertHttpSession(
  ctx: OpsRunCtx,
  action: 'read' | 'reply',
  sessionId: string,
): Promise<void> {
  if (
    ctx.caller.req !== undefined &&
    !(await ctx.service.host.authorizeSession(ctx.caller.req, action, sessionId))
  ) {
    throw new PierError('session_access_denied', '无权访问目标会话。', 403);
  }
}

async function recordOpsAudit(
  ctx: OpsRunCtx,
  matterId: string,
  matterTitle: string,
  title: string,
  summary: string,
  sessionId?: string,
): Promise<string> {
  const id = randomUUID();
  const { id: captainId, ownerId } = ctx.caller.captain;
  await ctx.service.store.createDigestEntry({
    id,
    captainId,
    ownerId,
    matterId,
    matterTitle,
    ...(sessionId && { sessionId }),
    title,
    summary,
    kind: 'filtered',
    needsLook: false,
  });
  return id;
}

/** Single mutation boundary for `scope.excludeGroupIds`; NEVER alters `isolatedGroupIds`. */
async function updateMatterMuteScope(
  ctx: OpsRunCtx,
  matterId: string,
  mode: 'mute' | 'unmute',
): Promise<CaptainInstance> {
  const { captain } = ctx.caller;
  const exclude = new Set(captain.scope.excludeGroupIds);
  if (mode === 'mute') exclude.add(matterId);
  else exclude.delete(matterId);
  const scope = {
    ...captain.scope,
    excludeGroupIds: [...exclude],
    isolatedGroupIds: [...captain.scope.isolatedGroupIds],
  };
  const updated = await ctx.service.store.updateCaptain(
    ctx.service.host.workspace().id,
    captain.ownerId,
    captain.id,
    { scope },
  );
  if (!updated) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
  return updated;
}

async function assertMatterAccessible(
  ctx: OpsRunCtx,
  matterId: string,
): Promise<{
  matterTitle: string;
  ancestorIds: readonly string[];
  matterCtx?: MattersContextView;
}> {
  const mattersEnabled = ctx.service.host.workspace().sessionGroupingPluginId === 'matters';
  let matterCtx: MattersContextView | undefined;
  if (mattersEnabled) {
    try {
      const url = `/api/matters/${encodeURIComponent(matterId)}`;
      matterCtx = await requestAuto<MattersContextView>(ctx, 'GET', url);
    } catch (error) {
      if (!(error instanceof PierError && (error.status === 403 || error.status === 404))) {
        throw error;
      }
    }
  }
  const ctxAncestors = matterCtx ? [...matterCtx.ancestors].reverse().map((a) => a.id) : undefined;
  const ancestorIds = ctx.acl.ancestorIdsByMatter.get(matterId) ?? ctxAncestors ?? [];
  assertScopeAllows(
    ctx.caller.captain,
    matterId,
    ancestorIds,
    '该事项已被隔离或超出当前船长作用域。',
  );
  if (
    (mattersEnabled && !matterCtx) ||
    (!mattersEnabled && ctx.acl.topologyAvailable && !ctx.acl.authorizedMatterIds.has(matterId))
  ) {
    throw new PierError('forbidden', '目标事项不存在或当前主体无权访问。', 403);
  }
  const rawTitle = matterCtx?.matter.title ?? ctx.acl.matterTitleById.get(matterId) ?? matterId;
  return { matterTitle: sanitizeProjectionText(rawTitle, 120, matterId), ancestorIds, matterCtx };
}

export async function diagnoseCaptainSession(
  service: CaptainService,
  caller: CaptainOpsCallerContext,
  input: CaptainSessionDiagnoseInput,
): Promise<CaptainSessionDiagnoseReport> {
  const ctx = await createOpsCtx(service, caller);
  const topo = ctx.acl.topology.get(input.sessionId);
  if (topo?.groupId) {
    assertScopeAllows(
      caller.captain,
      topo.groupId,
      topo.ancestorGroupIds ?? [],
      '该会话所属事项已被隔离或超出当前船长作用域。',
    );
  } else if (caller.captain.scope.kind === 'groups') {
    throw new PierError('matter_isolated', '该会话不在当前船长限定事项作用域内。', 403);
  }
  await assertHttpSession(ctx, 'read', input.sessionId);
  const turns = Math.max(1, Math.min(20, input.turns ?? 20));
  return buildSessionDiagnoseReport(await readSessionDetail(ctx, input.sessionId, turns), topo);
}

async function runPauseRetries(
  ctx: OpsRunCtx,
  input: Extract<CaptainMatterOpsInput, { action: 'pause_retries' }>,
): Promise<Record<string, unknown>> {
  const { matterTitle } = await assertMatterAccessible(ctx, input.matterId);
  if (input.sessionId) {
    const topo = ctx.acl.topology.get(input.sessionId);
    if (topo?.groupId && topo.groupId !== input.matterId) {
      throw new PierError('invalid_request', '指定会话不属于目标事项。', 400);
    }
    await assertHttpSession(ctx, 'read', input.sessionId);
  }
  let snoozeUntil: string;
  try {
    snoozeUntil = resolvePauseSnoozeUntil(input.until, input.durationMinutes);
  } catch {
    throw new PierError('invalid_request', '暂缓截止时间 until 不是有效的 ISO 时间戳。', 400);
  }

  const { captain } = ctx.caller;
  const cleanReason = sanitizeProjectionText(input.reason, 220, 'paused_to_prevent_retry_storm');
  const closeReason = `captain_pause_retries:${cleanReason}`;
  const candidates = await ctx.service.store.listInboxItems({
    captainId: captain.id,
    ownerId: captain.ownerId,
    matterId: input.matterId,
    ...(input.sessionId && { sessionId: input.sessionId }),
    states: ['open', 'delegated'],
    limit: 1000,
  });
  const snoozedItemIds: string[] = [];
  for (const item of candidates) {
    if (
      item.matterId !== input.matterId ||
      (input.sessionId && item.sessionId !== input.sessionId) ||
      !isTurnFailureInboxItem(item) ||
      item.replyRequestId
    ) {
      continue;
    }
    const updated = await ctx.service.store.updateInboxState(item.id, captain.id, item.version, {
      state: 'snoozed',
      snoozeUntil,
      closeReason,
    });
    if (updated) {
      snoozedItemIds.push(updated.id);
      await ctx.service.inbox.emitInboxUpdated(captain.ownerId, updated, {
        extra: { opsAction: 'pause_retries', snoozeUntil },
      });
    }
  }
  const mutedMatter = Boolean(input.muteMatter);
  if (mutedMatter) await updateMatterMuteScope(ctx, input.matterId, 'mute');

  const policyKey = `ops.pause_retries.${input.matterId}`;
  const pausePayload = {
    matterId: input.matterId,
    ...(input.sessionId && { sessionId: input.sessionId }),
    snoozeUntil,
    snoozedItemIds,
    mutedMatter,
    reason: cleanReason,
    recordedAt: new Date().toISOString(),
  };
  await ctx.service.store.upsertPolicy(captain.id, policyKey, JSON.stringify(pausePayload));
  const summary = `暂缓至 ${snoozeUntil}，已延后 ${snoozedItemIds.length} 张失败卡片（原因：${cleanReason}），未向原主控发送消息。`;
  const auditEntryId = await recordOpsAudit(
    ctx,
    input.matterId,
    matterTitle,
    `已暂缓异常重试：${matterTitle}`,
    summary,
    input.sessionId,
  );
  return buildPauseRetriesOutcome({
    matterId: input.matterId,
    sessionId: input.sessionId,
    snoozeUntil,
    snoozedItemIds,
    mutedMatter,
    policyKey,
    auditEntryId,
  });
}

async function resolveActiveParentLead(
  ctx: OpsRunCtx,
  parentId: string,
): Promise<{ sessionId: string; title: string }> {
  if (ctx.service.host.workspace().sessionGroupingPluginId === 'matters') {
    const evidence = await ctx.service.matters.queryRoutingEvidence({
      subject: ctx.caller.subject,
      scope: ctx.caller.captain.scope,
      matterIds: [parentId],
      limit: 1,
    });
    const cand = evidence.candidates.find((c) => c.matterId === parentId);
    if (
      !cand?.activeCoordinatorSessionId ||
      cand.status === 'unavailable' ||
      cand.status === 'ambiguous'
    ) {
      throw new PierError('no_active_parent_lead', '父事项当前没有唯一活跃主控，拒绝通知。', 409);
    }
    return {
      sessionId: cand.activeCoordinatorSessionId,
      title: sanitizeProjectionText(cand.title, 120, parentId),
    };
  }
  for (const [sid, info] of ctx.acl.topology) {
    if (info.groupId === parentId && info.role === 'lead' && !info.isManagedChild) {
      return { sessionId: sid, title: sanitizeProjectionText(info.groupTitle, 120, parentId) };
    }
  }
  throw new PierError('no_active_parent_lead', '未找到可用的活跃父事项主控。', 409);
}

async function runNotifyParent(
  ctx: OpsRunCtx,
  input: Extract<CaptainMatterOpsInput, { action: 'notify_parent' }>,
): Promise<Record<string, unknown>> {
  const { matterTitle, ancestorIds, matterCtx } = await assertMatterAccessible(ctx, input.matterId);
  const directParentId = matterCtx?.matter.parentId ?? ancestorIds[0];
  if (!directParentId) {
    throw new PierError('no_active_parent_lead', '目标事项不存在活跃父事项，无法通知父主控。', 409);
  }
  assertScopeAllows(
    ctx.caller.captain,
    directParentId,
    ancestorIds[0] === directParentId ? ancestorIds.slice(1) : [],
    '父事项已被隔离或超出当前船长作用域。',
  );
  const parent = await resolveActiveParentLead(ctx, directParentId);
  if (
    parent.sessionId === ctx.caller.captain.sessionId ||
    (input.childSessionId && parent.sessionId === input.childSessionId)
  ) {
    throw new PierError('no_active_parent_lead', '未找到可用的活跃父事项主控。', 409);
  }
  await assertHttpSession(ctx, 'reply', parent.sessionId);
  const requestId = input.requestId ?? randomUUID();
  const text = buildParentTakeoverBody({
    matterId: input.matterId,
    matterTitle,
    childSessionId: input.childSessionId,
    summary: input.summary,
  });
  const url = `/api/sessions/${encodeURIComponent(parent.sessionId)}/messages`;
  const receipt = await requestAuto<Receipt>(ctx, 'POST', url, {
    text,
    requestId,
    replyMode: 'none',
    ...(ctx.caller.captain.sessionId && { fromSessionId: ctx.caller.captain.sessionId }),
  });
  const auditSummary = `已向父事项「${parent.title}」主控 ${parent.sessionId} 发送单向异常接管通知（requestId=${requestId}）。`;
  const auditEntryId = await recordOpsAudit(
    ctx,
    input.matterId,
    matterTitle,
    `已通知父事项主控：${parent.title}`,
    auditSummary,
    parent.sessionId,
  );
  return {
    ok: true,
    action: 'notify_parent',
    matterId: input.matterId,
    parentMatterId: directParentId,
    parentMatterTitle: parent.title,
    parentLeadSessionId: parent.sessionId,
    requestId,
    receipt,
    auditEntryId,
  };
}

async function resolveHandoverTargetSession(
  ctx: OpsRunCtx,
  matterTitle: string,
  input: Extract<CaptainMatterOpsInput, { action: 'handover_lead' }>,
): Promise<string> {
  const { captain } = ctx.caller;
  if (input.toSessionId) {
    const toSessionId = input.toSessionId;
    const captainSessions = new Set(await ctx.service.store.listAllCaptainSessionIds());
    if (captain.sessionId) captainSessions.add(captain.sessionId);
    if (captainSessions.has(toSessionId)) {
      throw new PierError('cannot_handover_to_captain', '禁止将事项主控交接给船长自身会话。', 409);
    }
    if ((await ctx.service.host.readSessionProtection?.(toSessionId))?.preventGrouping) {
      throw new PierError(
        'session_group_protected',
        '目标会话受防分组保护，禁止作为事项主控。',
        409,
      );
    }
    const targetTopo = ctx.acl.topology.get(toSessionId);
    if (targetTopo?.groupId) {
      assertScopeAllows(
        captain,
        targetTopo.groupId,
        targetTopo.ancestorGroupIds ?? [],
        '目标接任会话所属事项已被隔离或超出船长作用域。',
      );
    }
    await assertHttpSession(ctx, 'reply', toSessionId);
    assertHealthyHandoverDetail(await readSessionDetail(ctx, toSessionId, 4));
    return toSessionId;
  }
  const rep = input.createReplacement;
  if (!rep)
    throw new PierError('invalid_request', '必须指定 toSessionId 或 createReplacement。', 400);
  let deviceId = rep.deviceId;
  if (!deviceId) {
    const devRes = await requestAuto<{
      devices?: Array<{ id: string; local?: boolean; online?: boolean }>;
    }>(ctx, 'GET', '/api/workspace/devices');
    const devices = devRes.devices ?? [];
    deviceId =
      devices.find((d) => d.local)?.id ?? devices.find((d) => d.online)?.id ?? devices[0]?.id;
    if (!deviceId)
      throw new PierError('device_unavailable', '未找到可用于创建替代主控会话的在线设备。', 503);
  }
  const receipt = await requestAuto<Receipt>(
    ctx,
    'POST',
    '/api/workspace/sessions',
    buildReplacementSessionPayload({
      deviceId,
      captain,
      matterTitle,
      requestId: randomUUID(),
      rep,
    }),
  );
  if (!receipt.sessionId) {
    throw new PierError(
      'replacement_session_create_failed',
      '创建替代主控会话未返回 sessionId。',
      502,
    );
  }
  return receipt.sessionId;
}

async function runHandoverLead(
  ctx: OpsRunCtx,
  input: Extract<CaptainMatterOpsInput, { action: 'handover_lead' }>,
): Promise<Record<string, unknown>> {
  const cleanAuthBasis = sanitizeProjectionText(input.authorizationBasis, 300, '');
  if (cleanAuthBasis.length < 4) {
    throw new PierError('authorization_required', '主控交接必须提供授权依据或熔断说明。', 400);
  }
  if (ctx.service.host.workspace().sessionGroupingPluginId !== 'matters') {
    throw new PierError('matters_unavailable', '事项底座未启用，无法执行原子主控交接。', 503);
  }
  const { matterTitle, matterCtx } = await assertMatterAccessible(ctx, input.matterId);
  if (matterCtx?.matter.status === 'archived') {
    throw new PierError('matter_archived', '目标事项已归档，禁止执行主控交接。', 409);
  }
  const targetSessionId = await resolveHandoverTargetSession(ctx, matterTitle, input);
  const requestId = input.requestId ?? randomUUID();
  const cleanNote = input.note ? sanitizeProjectionText(input.note, 800, '') : '';
  const note = cleanNote
    ? `[授权依据] ${cleanAuthBasis}\n${cleanNote}`
    : `[授权依据] ${cleanAuthBasis}`;
  const handoverUrl = `/api/matters/${encodeURIComponent(input.matterId)}/handover`;
  const handover = await requestAuto<MattersHandoverResponse>(ctx, 'POST', handoverUrl, {
    toSessionId: targetSessionId,
    ...(input.fromSessionId && { fromSessionId: input.fromSessionId }),
    note,
    notify: input.notify ?? true,
    askBrief: input.askBrief ?? false,
    requestId,
  });
  const auditSummary = `新主控 ${handover.toSessionId}，降级旧主控 ${handover.demotedCoordinatorIds.length} 个，移交托管 ${handover.transferredDelegations.length} 条（依据：${cleanAuthBasis}）。`;
  const auditEntryId = await recordOpsAudit(
    ctx,
    input.matterId,
    matterTitle,
    `已完成事项主控交接：${matterTitle}`,
    auditSummary,
    handover.toSessionId,
  );
  return buildHandoverOutcome({
    handover,
    createdReplacement: Boolean(input.createReplacement),
    authorizationBasis: cleanAuthBasis,
    requestId,
    auditEntryId,
  });
}

export async function executeCaptainMatterOps(
  service: CaptainService,
  caller: CaptainOpsCallerContext,
  input: CaptainMatterOpsInput,
): Promise<Record<string, unknown>> {
  const ctx = await createOpsCtx(service, caller);
  if (input.action === 'pause_retries') return runPauseRetries(ctx, input);
  if (input.action === 'notify_parent') return runNotifyParent(ctx, input);
  return runHandoverLead(ctx, input);
}

export async function manageCaptainPolicies(
  service: CaptainService,
  caller: CaptainOpsCallerContext,
  input: CaptainPolicyManageInput,
): Promise<Record<string, unknown>> {
  const ctx = await createOpsCtx(service, caller);
  const { captain } = caller;
  if (input.action === 'list') {
    if (input.matterId) await assertMatterAccessible(ctx, input.matterId);
    const rawPolicies = await service.store.listTriagePolicies({
      ownerSubject: captain.ownerId,
      captainId: captain.id,
      ...(input.matterId && { matterId: input.matterId }),
      includeGlobal: input.includeGlobal !== false,
    });
    return {
      ok: true,
      action: 'list',
      captainId: captain.id,
      policies: filterInScopePolicies(rawPolicies, captain, ctx.acl),
      mutedMatterIds: [...captain.scope.excludeGroupIds],
    };
  }
  if (input.action === 'add') {
    const effectiveMatterId =
      input.matterId ?? (input.patternKind === 'matter' ? input.patternValue : undefined);
    if (effectiveMatterId) await assertMatterAccessible(ctx, effectiveMatterId);
    const cleanNote = input.note ? sanitizeProjectionText(input.note, 300, '') : undefined;
    const { policy, created } = await service.store.createTriagePolicy({
      id: randomUUID(),
      ownerSubject: captain.ownerId,
      ...(input.scope !== 'global' && { captainId: captain.id }),
      ...(effectiveMatterId && { matterId: effectiveMatterId }),
      patternKind: input.patternKind,
      patternValue: input.patternValue,
      action: input.policyAction,
      ...(cleanNote && { note: cleanNote }),
    });
    return { ok: true, action: 'add', policy, created };
  }
  if (input.action === 'remove') {
    const existing = await service.store.getTriagePolicy(input.policyId);
    if (
      !existing ||
      existing.ownerSubject !== captain.ownerId ||
      (existing.captainId && existing.captainId !== captain.id) ||
      !(await service.store.deleteTriagePolicy(captain.ownerId, input.policyId))
    ) {
      throw new PierError('policy_not_found', '未找到属于当前船长的分诊策略。', 404);
    }
    return { ok: true, action: 'remove', policyId: input.policyId, deleted: true };
  }
  await assertMatterAccessible(ctx, input.matterId);
  const updated = await updateMatterMuteScope(ctx, input.matterId, input.action);
  return {
    ok: true,
    action: input.action,
    captainId: updated.id,
    matterId: input.matterId,
    muted: input.action === 'mute',
    excludeGroupIds: updated.scope.excludeGroupIds,
    isolatedGroupIds: updated.scope.isolatedGroupIds,
  };
}
