import { PierError, type Detail } from '@ai-pier/core';
import type { PluginSubject, SessionTopologyInfo } from '@ai-pier/core/plugin';
import type { CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  buildMemoryPreview,
  extractLatestVisibleAssistantConclusion,
  extractVisibleSessionTail,
  normalizeMemoryTags,
  sanitizeDelegationEscalation,
  sanitizeDelegationReceipt,
  stripThinkingAndToolNoise,
  type CaptainDelegationDetailResponse,
  type CaptainDelegationDoneWhenItem,
  type CaptainDelegationEscalationView,
  type CaptainDelegationGetInput,
  type CaptainDelegationReceiptView,
  type CaptainDelegationWorktreeView,
  type CaptainMatterMemoriesListInput,
  type CaptainMatterMemoriesListResponse,
  type CaptainMatterMemoryCatalogItem,
  type CaptainMatterMemoryDetail,
  type CaptainMatterMemoryGetInput,
  type CaptainSessionTailInput,
  type CaptainSessionTailResponse,
} from './schemas-context.ts';
import { buildOpsAclContext, type MattersContextView, type OpsAclContext } from './schemas-ops.ts';
import { evaluateCaptainScope, evaluateStandaloneSessionScope } from './scope.ts';
import type { CaptainService } from './service.ts';

export interface CaptainContextCallerContext {
  captain: CaptainInstance;
  subject: PluginSubject;
  req?: unknown;
}

interface ContextRunCtx {
  service: CaptainService;
  caller: CaptainContextCallerContext;
  acl: OpsAclContext;
}

interface RawMatterMemoryEntry {
  id: string;
  matterId: string;
  key: string;
  title?: string;
  content: string;
  tags?: unknown;
  updatedBy?: string;
  updatedAt: string;
}

interface RawInheritedMemoryGroup {
  matterId: string;
  matterTitle?: string;
  depth: number;
  entries: RawMatterMemoryEntry[];
}

interface RawGlobalMemoryEntry {
  id: string;
  key: string;
  title?: string;
  summary?: string;
  content: string;
  tags?: unknown;
  updatedBy?: string;
  updatedAt: string;
  deletedAt?: string;
}

interface RawEffectiveMatterMemory {
  matterId: string;
  global?: RawGlobalMemoryEntry[];
  ancestors: RawInheritedMemoryGroup[];
  own: RawMatterMemoryEntry[];
}

interface RawMatterDelegation {
  id: string;
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  goal: string;
  acceptanceCriteria?: string;
  doneWhen?: CaptainDelegationDoneWhenItem[];
  status: string;
  dispatchMode?: string;
  autoRounds: number;
  maxAutoRounds: number;
  lastChildActivity?: Detail['session']['activity']['state'];
  lastSummary?: string;
  receipt?: CaptainDelegationReceiptView;
  escalation?: CaptainDelegationEscalationView;
  pendingCallback: boolean;
  worktreeManaged?: boolean;
  worktreePath?: string;
  worktreeBranch?: string;
  worktreeRepoRoot?: string;
  worktreeBaseBranch?: string;
  worktreeBaseCommit?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

interface ResolvedEffectiveMemoryEntry {
  key: string;
  title: string | null;
  content: string;
  tags: string[];
  scope: 'own' | 'inherited' | 'global';
  sourceMatterId: string | null;
  sourceMatterTitle: string | null;
  inherited: boolean;
  updatedAt: string;
  updatedBy: string | null;
}

function assertScopeAllows(
  captain: CaptainInstance,
  matterId: string,
  ancestors: readonly string[],
  message: string,
): void {
  const decision = evaluateCaptainScope(captain.scope, matterId, ancestors, captain.scopeCorrupted);
  if (decision.isolated || !decision.inScope) {
    throw new PierError('matter_isolated', message, 403);
  }
}

async function createContextRunCtx(
  service: CaptainService,
  caller: CaptainContextCallerContext,
): Promise<ContextRunCtx> {
  if (caller.captain.scopeCorrupted) {
    throw new PierError('captain_scope_corrupted', '船长作用域配置损坏，已拒绝读取。', 409);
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
      '[pier.captain] Context topology lookup failed; failing closed:',
      error instanceof Error ? error.message : String(error),
    );
  }
  return { service, caller, acl: buildOpsAclContext(true, topology) };
}

async function requestRead<T>(ctx: ContextRunCtx, url: string): Promise<T> {
  return ctx.service.host.requestAs<T>(ctx.caller.subject, {
    origin: 'automation',
    method: 'GET',
    url,
  });
}

function assertMattersEnabled(ctx: ContextRunCtx): void {
  if (ctx.service.host.workspace().sessionGroupingPluginId !== 'matters') {
    throw new PierError('matters_unavailable', '事项底座未启用，无法读取事项记忆或委托详情。', 503);
  }
}

interface MattersFullContextView extends MattersContextView {
  memory?: RawEffectiveMatterMemory;
  delegations?: RawMatterDelegation[];
}

async function assertMatterReadable(
  ctx: ContextRunCtx,
  matterId: string,
): Promise<{
  matterTitle: string;
  ancestorIds: readonly string[];
  matterCtx: MattersFullContextView;
}> {
  assertMattersEnabled(ctx);
  let matterCtx: MattersFullContextView | undefined;
  let fetchError: PierError | undefined;
  try {
    matterCtx = await requestRead<MattersFullContextView>(
      ctx,
      `/api/matters/${encodeURIComponent(matterId)}`,
    );
  } catch (error) {
    if (error instanceof PierError && (error.status === 403 || error.status === 404)) {
      fetchError = error;
    } else {
      throw error;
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
  if (!matterCtx) {
    if (fetchError?.status === 404) {
      throw new PierError('matter_not_found', '未找到指定的事项。', 404);
    }
    throw new PierError('forbidden', '当前主体无权访问目标事项。', 403);
  }
  const rawTitle = matterCtx.matter.title ?? ctx.acl.matterTitleById.get(matterId) ?? matterId;
  return {
    matterTitle: sanitizeProjectionText(rawTitle, 120, matterId),
    ancestorIds,
    matterCtx,
  };
}

function flattenEffectiveMemories(
  memory: RawEffectiveMatterMemory,
  matterTitle: string,
  captain: CaptainInstance,
  includeInherited: boolean,
): ResolvedEffectiveMemoryEntry[] {
  const seenKeys = new Set<string>();
  const entries: ResolvedEffectiveMemoryEntry[] = [];
  const isolatedSet = new Set(captain.scope.isolatedGroupIds);

  for (const own of memory.own ?? []) {
    if (seenKeys.has(own.key)) continue;
    seenKeys.add(own.key);
    entries.push({
      key: own.key,
      title: own.title?.trim() || null,
      content: own.content,
      tags: normalizeMemoryTags(own.tags),
      scope: 'own',
      sourceMatterId: own.matterId || memory.matterId,
      sourceMatterTitle: matterTitle,
      inherited: false,
      updatedAt: own.updatedAt,
      updatedBy: own.updatedBy ?? null,
    });
  }

  if (!includeInherited) return entries;

  // Ancestors arrive root-first (depth 0 -> direct parent); reverse so closest ancestor wins.
  const ancestorsClosestFirst = [...(memory.ancestors ?? [])].reverse();
  for (const group of ancestorsClosestFirst) {
    if (isolatedSet.has(group.matterId)) continue;
    const sourceTitle = group.matterTitle
      ? sanitizeProjectionText(group.matterTitle, 120, group.matterId)
      : group.matterId;
    for (const item of group.entries ?? []) {
      if (seenKeys.has(item.key)) continue;
      seenKeys.add(item.key);
      entries.push({
        key: item.key,
        title: item.title?.trim() || null,
        content: item.content,
        tags: normalizeMemoryTags(item.tags),
        scope: 'inherited',
        sourceMatterId: item.matterId || group.matterId,
        sourceMatterTitle: sourceTitle,
        inherited: true,
        updatedAt: item.updatedAt,
        updatedBy: item.updatedBy ?? null,
      });
    }
  }

  for (const g of memory.global ?? []) {
    if (g.deletedAt || seenKeys.has(g.key)) continue;
    seenKeys.add(g.key);
    entries.push({
      key: g.key,
      title: g.title?.trim() || null,
      content: g.content,
      tags: normalizeMemoryTags(g.tags),
      scope: 'global',
      sourceMatterId: null,
      sourceMatterTitle: null,
      inherited: true,
      updatedAt: g.updatedAt,
      updatedBy: g.updatedBy ?? null,
    });
  }

  return entries;
}

export async function listCaptainMatterMemories(
  service: CaptainService,
  caller: CaptainContextCallerContext,
  input: CaptainMatterMemoriesListInput,
): Promise<CaptainMatterMemoriesListResponse> {
  const ctx = await createContextRunCtx(service, caller);
  const { matterTitle, matterCtx } = await assertMatterReadable(ctx, input.matterId);
  const rawMemory: RawEffectiveMatterMemory = matterCtx.memory ?? {
    matterId: input.matterId,
    ancestors: [],
    own: [],
  };
  const resolved = flattenEffectiveMemories(
    rawMemory,
    matterTitle,
    caller.captain,
    input.includeInherited,
  );
  const items: CaptainMatterMemoryCatalogItem[] = resolved.map((entry) => ({
    key: entry.key,
    title: entry.title,
    tags: entry.tags,
    scope: entry.scope,
    sourceMatterId: entry.sourceMatterId,
    sourceMatterTitle: entry.sourceMatterTitle,
    inherited: entry.inherited,
    updatedAt: entry.updatedAt,
    updatedBy: entry.updatedBy,
    bytes: Buffer.byteLength(entry.content, 'utf8'),
    chars: entry.content.length,
    preview: buildMemoryPreview(entry.content),
  }));
  return {
    matterId: input.matterId,
    matterTitle,
    includeInherited: input.includeInherited,
    total: items.length,
    items,
  };
}

export async function getCaptainMatterMemory(
  service: CaptainService,
  caller: CaptainContextCallerContext,
  input: CaptainMatterMemoryGetInput,
): Promise<CaptainMatterMemoryDetail> {
  const ctx = await createContextRunCtx(service, caller);
  const { matterTitle, matterCtx } = await assertMatterReadable(ctx, input.matterId);
  const rawMemory: RawEffectiveMatterMemory = matterCtx.memory ?? {
    matterId: input.matterId,
    ancestors: [],
    own: [],
  };
  const resolved = flattenEffectiveMemories(
    rawMemory,
    matterTitle,
    caller.captain,
    input.includeInherited,
  );
  const found = resolved.find((entry) => entry.key === input.key);
  if (!found) {
    throw new PierError('memory_not_found', `未找到共享记忆条目：${input.key}`, 404);
  }
  return {
    matterId: input.matterId,
    matterTitle,
    key: found.key,
    title: found.title,
    content: found.content,
    tags: found.tags,
    scope: found.scope,
    sourceMatterId: found.sourceMatterId,
    sourceMatterTitle: found.sourceMatterTitle,
    inherited: found.inherited,
    updatedAt: found.updatedAt,
    updatedBy: found.updatedBy,
    bytes: Buffer.byteLength(found.content, 'utf8'),
    chars: found.content.length,
  };
}

function buildWorktreeView(del: RawMatterDelegation): CaptainDelegationWorktreeView | null {
  if (
    del.worktreeManaged === undefined &&
    !del.worktreePath &&
    !del.worktreeBranch &&
    !del.worktreeRepoRoot &&
    !del.worktreeBaseBranch &&
    !del.worktreeBaseCommit
  ) {
    return null;
  }
  return {
    managed: Boolean(del.worktreeManaged),
    ...(del.worktreePath && { path: del.worktreePath }),
    ...(del.worktreeBranch && { branch: del.worktreeBranch }),
    ...(del.worktreeRepoRoot && { repoRoot: del.worktreeRepoRoot }),
    ...(del.worktreeBaseBranch && { baseBranch: del.worktreeBaseBranch }),
    ...(del.worktreeBaseCommit && { baseCommit: del.worktreeBaseCommit }),
  };
}

async function readOptionalChildConclusion(
  ctx: ContextRunCtx,
  childSessionId: string,
): Promise<string | null> {
  if (
    ctx.caller.req !== undefined &&
    !(await ctx.service.host.authorizeSession(ctx.caller.req, 'read', childSessionId))
  ) {
    return null;
  }
  try {
    const detail = await requestRead<Detail>(
      ctx,
      `/api/sessions/${encodeURIComponent(childSessionId)}?turns=4`,
    );
    return extractLatestVisibleAssistantConclusion(detail);
  } catch (error) {
    if (error instanceof PierError && (error.status === 403 || error.status === 404)) {
      return null;
    }
    console.warn(
      '[pier.captain] Child session conclusion read unavailable for delegation detail:',
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

export async function getCaptainDelegation(
  service: CaptainService,
  caller: CaptainContextCallerContext,
  input: CaptainDelegationGetInput,
): Promise<CaptainDelegationDetailResponse> {
  const ctx = await createContextRunCtx(service, caller);
  assertMattersEnabled(ctx);
  const workspace = await requestRead<{ delegations?: RawMatterDelegation[] }>(
    ctx,
    '/api/matters/workspace',
  );
  const wsDel = (workspace.delegations ?? []).find((item) => item.id === input.delegationId);
  if (!wsDel) {
    throw new PierError('delegation_not_found', '未找到指定的委托记录。', 404);
  }
  const { matterTitle, matterCtx } = await assertMatterReadable(ctx, wsDel.matterId);
  const del = matterCtx.delegations?.find((item) => item.id === input.delegationId) ?? wsDel;
  const latestChildConclusion = await readOptionalChildConclusion(ctx, del.childSessionId);
  const cleanedSummary = del.lastSummary ? stripThinkingAndToolNoise(del.lastSummary) : '';
  const digest = cleanedSummary || latestChildConclusion || null;

  const doneWhen: CaptainDelegationDoneWhenItem[] = (del.doneWhen ?? []).map((item) => ({
    id: item.id,
    text: stripThinkingAndToolNoise(item.text) || item.text,
    status: item.status,
    ...(item.evidence && {
      evidence: stripThinkingAndToolNoise(item.evidence) || item.evidence,
    }),
    ...(item.updatedAt && { updatedAt: item.updatedAt }),
  }));

  return {
    delegationId: del.id,
    matterId: del.matterId,
    matterTitle,
    goal: stripThinkingAndToolNoise(del.goal) || del.goal,
    acceptanceCriteria: del.acceptanceCriteria
      ? stripThinkingAndToolNoise(del.acceptanceCriteria) || null
      : null,
    status: del.status,
    dispatchMode: del.dispatchMode ?? null,
    rounds: {
      autoRounds: del.autoRounds,
      maxAutoRounds: del.maxAutoRounds,
    },
    doneWhen,
    childSessionId: del.childSessionId,
    supervisorSessionId: del.supervisorSessionId,
    worktree: buildWorktreeView(del),
    receipt: sanitizeDelegationReceipt(del.receipt),
    digest,
    latestChildConclusion,
    escalation: sanitizeDelegationEscalation(del.escalation),
    lastChildActivity: del.lastChildActivity ?? null,
    pendingCallback: Boolean(del.pendingCallback),
    createdAt: del.createdAt,
    updatedAt: del.updatedAt,
    completedAt: del.completedAt ?? null,
  };
}

async function resolveSessionScopeCheck(
  ctx: ContextRunCtx,
  sessionId: string,
): Promise<SessionTopologyInfo | undefined> {
  const topo = ctx.acl.topology.get(sessionId);
  if (topo?.groupId) {
    assertScopeAllows(
      ctx.caller.captain,
      topo.groupId,
      topo.ancestorGroupIds ?? [],
      '该会话所属事项已被隔离或超出当前船长作用域。',
    );
    return topo;
  }
  if (ctx.caller.captain.scope.kind === 'groups') {
    throw new PierError('matter_isolated', '该会话不在当前船长限定事项作用域内。', 403);
  }
  // Defense-in-depth: if topology lacked this session (e.g. non-lead or uncached binding) and
  // isolatedGroupIds is non-empty, query Matters session context to verify it is not bound to an isolated Matter.
  if (
    ctx.service.host.workspace().sessionGroupingPluginId === 'matters' &&
    ctx.caller.captain.scope.isolatedGroupIds.length > 0
  ) {
    try {
      const sessCtx = await requestRead<{ bound?: boolean; matter?: { id?: string } }>(
        ctx,
        `/api/matters/sessions/${encodeURIComponent(sessionId)}/context`,
      );
      if (sessCtx?.bound && sessCtx.matter?.id) {
        await assertMatterReadable(ctx, sessCtx.matter.id);
        return topo;
      }
    } catch (error) {
      if (error instanceof PierError && error.status === 404) {
        // Session is unassigned to any Matter; continue to standalone scope check.
      } else {
        throw error;
      }
    }
  }
  const standalone = evaluateStandaloneSessionScope(
    ctx.caller.captain.scope,
    sessionId,
    ctx.caller.captain.scopeCorrupted,
  );
  if (!standalone.allowed) {
    throw new PierError(
      'matter_isolated',
      standalone.reason === 'session_muted'
        ? '该独立会话已被当前船长静音，拒绝读取。'
        : '当前船长已关闭独立会话代理，拒绝读取该独立会话。',
      403,
    );
  }
  return topo;
}

export async function getCaptainSessionTail(
  service: CaptainService,
  caller: CaptainContextCallerContext,
  input: CaptainSessionTailInput,
): Promise<CaptainSessionTailResponse> {
  const ctx = await createContextRunCtx(service, caller);
  const topo = await resolveSessionScopeCheck(ctx, input.sessionId);
  if (
    caller.req !== undefined &&
    !(await service.host.authorizeSession(caller.req, 'read', input.sessionId))
  ) {
    throw new PierError('session_access_denied', '无权读取该会话内容。', 403);
  }
  let detail: Detail;
  try {
    detail = await requestRead<Detail>(
      ctx,
      `/api/sessions/${encodeURIComponent(input.sessionId)}?turns=${input.turns}`,
    );
  } catch (error) {
    if (error instanceof PierError && error.status === 403) {
      throw new PierError('session_access_denied', '无权读取该会话内容。', 403);
    }
    if (error instanceof PierError && error.status === 404) {
      throw new PierError('session_not_found', '未找到指定的会话。', 404);
    }
    throw error;
  }
  return extractVisibleSessionTail(detail, topo, input.turns);
}
