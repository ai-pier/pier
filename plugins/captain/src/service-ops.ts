import { randomUUID } from 'node:crypto';
import { PierError, type Detail, type Receipt } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import { recordOpsLedger } from './digest-ledger.ts';
import type { CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  buildOpsAclContext,
  buildParentTakeoverBody,
  buildPauseRetriesOutcome,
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
  type OpsAclContext,
} from './schemas-ops.ts';
import { evaluateCaptainScope, evaluateStandaloneSessionScope } from './scope.ts';
import type { CaptainService } from './service.ts';
import { runHandoverLead } from './service-ops-handover.ts';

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
  basis?: string,
): Promise<string> {
  return recordOpsLedger({
    store: ctx.service.store,
    captain: ctx.caller.captain,
    matterId,
    matterTitle,
    sessionId,
    title,
    basis,
    outcome: summary,
    kind: 'filtered',
  });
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
  } else {
    if (caller.captain.scope.kind === 'groups') {
      throw new PierError('matter_isolated', '该会话不在当前船长限定事项作用域内。', 403);
    }
    if (
      service.host.workspace().sessionGroupingPluginId === 'matters' &&
      caller.captain.scope.isolatedGroupIds.length > 0
    ) {
      try {
        const sessCtx = await requestAuto<{ bound?: boolean; matter?: { id?: string } }>(
          ctx,
          'GET',
          `/api/matters/sessions/${encodeURIComponent(input.sessionId)}/context`,
        );
        if (sessCtx?.bound && sessCtx.matter?.id) {
          await assertMatterAccessible(ctx, sessCtx.matter.id);
        }
      } catch (error) {
        if (!(error instanceof PierError && error.status === 404)) throw error;
      }
    }
    const standalone = evaluateStandaloneSessionScope(
      caller.captain.scope,
      input.sessionId,
      caller.captain.scopeCorrupted,
    );
    if (!standalone.allowed) {
      throw new PierError(
        'matter_isolated',
        standalone.reason === 'session_muted'
          ? '该独立会话已被当前船长静音，拒绝诊断。'
          : '当前船长已关闭独立会话代理，拒绝诊断该独立会话。',
        403,
      );
    }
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
    `暂停异常重试（原因：${cleanReason}）`,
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
    input.summary,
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

export async function executeCaptainMatterOps(
  service: CaptainService,
  caller: CaptainOpsCallerContext,
  input: CaptainMatterOpsInput,
): Promise<Record<string, unknown>> {
  const ctx = await createOpsCtx(service, caller);
  if (input.action === 'pause_retries') return runPauseRetries(ctx, input);
  if (input.action === 'notify_parent') return runNotifyParent(ctx, input);
  return runHandoverLead(ctx, input, {
    assertScopeAllows,
    assertMatterAccessible,
    assertHttpSession,
    readSessionDetail,
    requestAuto,
    recordOpsAudit,
  });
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
      watchStandaloneSessions: captain.scope.watchStandaloneSessions !== false,
      mutedSessionIds: [...(captain.scope.excludeSessionIds ?? [])],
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
  if (input.action === 'set_standalone_watch') {
    const scope = { ...captain.scope, watchStandaloneSessions: input.enabled };
    const updated = await service.store.updateCaptain(
      service.host.workspace().id,
      captain.ownerId,
      captain.id,
      { scope },
    );
    if (!updated) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    return {
      ok: true,
      action: 'set_standalone_watch',
      captainId: updated.id,
      watchStandaloneSessions: updated.scope.watchStandaloneSessions !== false,
      excludeSessionIds: updated.scope.excludeSessionIds ?? [],
    };
  }
  if (input.action === 'mute_session' || input.action === 'unmute_session') {
    if (input.action === 'mute_session') {
      await assertHttpSession(ctx, 'read', input.sessionId);
      await readSessionDetail(ctx, input.sessionId, 1);
    }
    const excludeSessions = new Set(captain.scope.excludeSessionIds ?? []);
    if (input.action === 'mute_session') excludeSessions.add(input.sessionId);
    else excludeSessions.delete(input.sessionId);
    const updated = await service.store.updateCaptain(
      service.host.workspace().id,
      captain.ownerId,
      captain.id,
      { scope: { ...captain.scope, excludeSessionIds: [...excludeSessions] } },
    );
    if (!updated) throw new PierError('captain_not_found', '未找到指定的船长实例。', 404);
    return {
      ok: true,
      action: input.action,
      captainId: updated.id,
      sessionId: input.sessionId,
      muted: input.action === 'mute_session',
      excludeSessionIds: updated.scope.excludeSessionIds ?? [],
    };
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
