import { randomUUID } from 'node:crypto';
import { PierError, type Detail } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginAgentToolDefinition,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import { toMcpInboxItemView, type CaptainMcpInboxItemView } from './delegate-prompt.ts';
import { resolveTrustedMcpCaptain } from './identity.ts';
import type { CaptainMattersClient, MattersRoutingCandidate } from './matters-client.ts';
import type { CaptainInboxItem, CaptainInboxState, CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  captainInboxListInputSchema,
  captainInboxResolveInputSchema,
  type CaptainInboxResolveInput,
} from './schemas.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainService } from './service.ts';
import { isActionableOpenDecision } from './triage-pipeline.ts';

const INBOX_STATE_ENUM: readonly CaptainInboxState[] = [
  'open',
  'delegated',
  'replied',
  'snoozed',
  'dismissed',
  'archived',
  'resolved_externally',
  'superseded',
];
const DEFAULT_LIST_STATES: readonly CaptainInboxState[] = ['open', 'delegated', 'snoozed'];
const RESOLVABLE_STATES = new Set<CaptainInboxState>(['open', 'delegated', 'snoozed']);
const REOPENABLE_STATES = new Set<CaptainInboxState>(['delegated', 'snoozed']);

type MatterAccessOutcome = 'ok' | 'isolated' | 'muted' | 'forbidden';

interface SubjectInboxAcl {
  checkMatterAccess(matterId: string, opts: { checkMuted: boolean }): Promise<MatterAccessOutcome>;
  canReadSession(sessionId: string): Promise<boolean>;
  verifyLeadUnchanged(item: CaptainInboxItem): Promise<void>;
}

async function createSubjectInboxAcl(params: {
  host: PierPluginServerHost;
  matters: CaptainMattersClient;
  captain: CaptainInstance;
  subject: PluginSubject;
}): Promise<SubjectInboxAcl> {
  const { host, matters, captain, subject } = params;
  let topologyAvailable = false;
  let topology: ReadonlyMap<string, SessionTopologyInfo> = new Map();
  if (typeof host.readSessionTopology === 'function') {
    topologyAvailable = true;
    try {
      topology = await host.readSessionTopology({
        principal: { id: subject.id, role: subject.role },
      });
    } catch (error) {
      console.warn(
        '[pier.captain] MCP inbox topology ACL lookup failed; failing closed:',
        error instanceof Error ? error.message : String(error),
      );
      topology = new Map();
    }
  }

  const authorizedMatterIds = new Set<string>();
  const ancestorIdsByMatter = new Map<string, readonly string[]>();
  for (const info of topology.values()) {
    if (!info.groupId) continue;
    authorizedMatterIds.add(info.groupId);
    if (info.ancestorGroupIds?.length) {
      ancestorIdsByMatter.set(info.groupId, info.ancestorGroupIds);
    }
  }

  const mattersEnabled = host.workspace().sessionGroupingPluginId === 'matters';
  const matterCandidateCache = new Map<string, Promise<MattersRoutingCandidate | null>>();
  const loadMatterCandidate = (matterId: string): Promise<MattersRoutingCandidate | null> => {
    const cached = matterCandidateCache.get(matterId);
    if (cached) return cached;
    const pending = matters
      .queryRoutingEvidence({
        subject,
        scope: captain.scope,
        matterIds: [matterId],
        limit: 1,
      })
      .then((res) => res.candidates.find((c) => c.matterId === matterId) ?? null)
      .catch((error) => {
        console.warn(
          '[pier.captain] MCP inbox matter ACL check failed; failing closed:',
          error instanceof Error ? error.message : String(error),
        );
        return null;
      });
    matterCandidateCache.set(matterId, pending);
    return pending;
  };

  const sessionReadCache = new Map<string, Promise<boolean>>();
  const canReadSession = (sessionId: string): Promise<boolean> => {
    const cached = sessionReadCache.get(sessionId);
    if (cached) return cached;
    const pending = host
      .requestAs<Detail>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(sessionId)}?turns=1`,
      })
      .then(() => true)
      .catch((error) => {
        console.warn(
          '[pier.captain] MCP inbox session ACL check failed; failing closed:',
          error instanceof Error ? error.message : String(error),
        );
        return false;
      });
    sessionReadCache.set(sessionId, pending);
    return pending;
  };

  const checkMatterAccess = async (
    matterId: string,
    opts: { checkMuted: boolean },
  ): Promise<MatterAccessOutcome> => {
    const ancestors = ancestorIdsByMatter.get(matterId) ?? [];
    const decision = evaluateCaptainScope(
      captain.scope,
      matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (decision.isolated || !decision.inScope || captain.scopeCorrupted) {
      return 'isolated';
    }
    if (opts.checkMuted && decision.muted) {
      return 'muted';
    }
    if (topologyAvailable && !authorizedMatterIds.has(matterId)) {
      return 'forbidden';
    }
    if (mattersEnabled && !(await loadMatterCandidate(matterId))) {
      return 'forbidden';
    }
    return 'ok';
  };

  const verifyLeadUnchanged = async (item: CaptainInboxItem): Promise<void> => {
    if (topologyAvailable) {
      const currentTopo = topology.get(item.sessionId);
      if (!currentTopo || currentTopo.groupId !== item.matterId || currentTopo.role !== 'lead') {
        throw new PierError(
          'lead_session_changed',
          '原事项主控已变更或失效，请重新确认后再回复。',
          409,
        );
      }
    }
    if (mattersEnabled) {
      const candidate = await loadMatterCandidate(item.matterId);
      if (
        !candidate ||
        candidate.status === 'unavailable' ||
        candidate.status === 'ambiguous' ||
        !candidate.activeCoordinatorSessionId ||
        candidate.activeCoordinatorSessionId !== item.sessionId
      ) {
        throw new PierError(
          'lead_session_changed',
          candidate?.status === 'ambiguous'
            ? '原事项当前存在多个活跃主控，无法唯一确定回复目标，请先人工确认后再回复。'
            : '原事项主控已变更或当前不可用，请重新确认后再回复。',
          409,
        );
      }
    }
  };

  return { checkMatterAccess, canReadSession, verifyLeadUnchanged };
}

async function assertItemReadableByCaptain(
  acl: SubjectInboxAcl,
  item: CaptainInboxItem,
): Promise<void> {
  const matterAccess = await acl.checkMatterAccess(item.matterId, { checkMuted: false });
  if (matterAccess === 'isolated') {
    throw new PierError('matter_isolated', '该事项已被隔离或超出当前船长作用域。', 403);
  }
  if (matterAccess !== 'ok') {
    throw new PierError('forbidden', '无权访问该原事项。', 403);
  }
  if (!(await acl.canReadSession(item.sessionId))) {
    throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
  }
}

async function resolveInboxItemForCaptain(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  input: CaptainInboxResolveInput;
}): Promise<Record<string, unknown>> {
  const { service, captain, subject, input } = params;
  const { store } = service;
  const item = await store.getInboxItem(input.itemId);
  if (!item || item.captainId !== captain.id || item.ownerId !== captain.ownerId) {
    throw new PierError('inbox_item_not_found', '未找到属于当前船长的收件箱条目。', 404);
  }

  const acl = await createSubjectInboxAcl({
    host: service.host,
    matters: service.matters,
    captain,
    subject,
  });
  await assertItemReadableByCaptain(acl, item);

  const expectedVersion = input.expectedVersion ?? item.version;
  if (input.expectedVersion !== undefined && input.expectedVersion !== item.version) {
    throw new PierError('version_conflict', '该收件箱条目版本已变更，请先重新查询。', 409);
  }

  if (input.action === 'dismiss') {
    if (!RESOLVABLE_STATES.has(item.state)) {
      throw new PierError('invalid_inbox_state', `当前状态 ${item.state} 不支持关闭。`, 409);
    }
    if (item.replyRequestId) {
      throw new PierError('version_conflict', '该条目正在向原主控投递回复，禁止直接关闭。', 409);
    }
    const closeReason = input.reason
      ? `captain_dismiss:${sanitizeProjectionText(input.reason, 200, 'dismissed')}`
      : 'captain_dismiss:verified_no_action';
    const updated = await store.updateInboxState(item.id, captain.id, expectedVersion, {
      state: 'dismissed',
      replyRequestId: null,
      closeReason,
    });
    if (!updated) {
      throw new PierError('version_conflict', '该收件箱条目版本冲突。', 409);
    }
    await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
      extra: { resolvedBy: 'captain_mcp' },
    });
    return { ok: true, action: 'dismiss', item: toMcpInboxItemView(updated) };
  }

  if (input.action === 'archive_progress') {
    if (!RESOLVABLE_STATES.has(item.state)) {
      throw new PierError('invalid_inbox_state', `当前状态 ${item.state} 不支持归档进展。`, 409);
    }
    if (item.replyRequestId) {
      throw new PierError('version_conflict', '该条目正在向原主控投递回复，禁止直接归档。', 409);
    }
    const closeReason = input.reason
      ? `captain_archive:${sanitizeProjectionText(input.reason, 200, 'archived')}`
      : 'captain_archive:progress_update';
    const { item: archived, policy } = await service.inbox.archiveItemToDigest({
      ownerId: captain.ownerId,
      item,
      expectedVersion,
      learnScope: input.learnScope,
      closeReason,
      note: input.note,
      extraEvent: { resolvedBy: 'captain_mcp' },
    });
    return {
      ok: true,
      action: 'archive_progress',
      item: toMcpInboxItemView(archived),
      ...(policy && { policy }),
    };
  }

  if (input.action === 'reopen') {
    if (!REOPENABLE_STATES.has(item.state)) {
      throw new PierError('invalid_inbox_state', `当前状态 ${item.state} 不支持退回待处理。`, 409);
    }
    if (item.replyRequestId) {
      throw new PierError('version_conflict', '该条目正在向原主控投递回复，禁止退回。', 409);
    }
    const cleanNote = input.note ? sanitizeProjectionText(input.note, 220, '') : '';
    const cleanQuestion = input.question ? sanitizeProjectionText(input.question, 400, '') : '';
    const updated = await store.updateInboxState(item.id, captain.id, expectedVersion, {
      state: 'open',
      snoozeUntil: null,
      replyRequestId: null,
      closeReason: cleanNote ? `captain_reopen:${cleanNote}` : null,
      ...(cleanQuestion && { question: cleanQuestion }),
    });
    if (!updated) {
      throw new PierError('version_conflict', '该收件箱条目版本冲突。', 409);
    }
    await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
      extra: { resolvedBy: 'captain_mcp', reopened: true },
    });
    return {
      ok: true,
      action: 'reopen',
      item: toMcpInboxItemView(updated),
      ...(cleanNote && { note: cleanNote }),
    };
  }

  if (!RESOLVABLE_STATES.has(item.state)) {
    throw new PierError('invalid_inbox_state', `当前状态 ${item.state} 不支持回复原主控。`, 409);
  }
  await acl.verifyLeadUnchanged(item);
  const requestId = input.requestId ?? randomUUID();
  const closeReason = `captain_reply:${sanitizeProjectionText(input.authorizationBasis, 200, 'authorized')}`;
  const { item: replied, receipt } = await service.inbox.deliverSubjectInboxMessage({
    subject,
    ownerId: captain.ownerId,
    captain,
    item,
    expectedVersion,
    requestId,
    targetSessionId: item.sessionId,
    origin: 'automation',
    targetState: 'replied',
    text: input.replyText,
    closeReason,
    eventExtra: { resolvedBy: 'captain_mcp', replyRequestId: requestId },
  });
  return {
    ok: true,
    action: 'reply',
    item: toMcpInboxItemView(replied),
    receipt,
    replyRequestId: requestId,
  };
}

export function createCaptainInboxTools(service: CaptainService): PluginAgentToolDefinition[] {
  const listTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_list',
    title: 'List Captain Inbox Items',
    description:
      'Read-only ACL-scoped list of this Captain’s inbox items (defaults to open, delegated, and snoozed) with metadata, sanitized question, options, summary, and context.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        state: { type: 'string', enum: [...INBOX_STATE_ENUM] },
        states: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string', enum: [...INBOX_STATE_ENUM] },
        },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxListInputSchema.safeParse(rawInput ?? {});
      if (!parsed.success) {
        throw new PierError('invalid_request', 'captain_inbox_list 参数无效。', 400);
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      const acl = await createSubjectInboxAcl({
        host: service.host,
        matters: service.matters,
        captain,
        subject,
      });

      if (parsed.data.itemId) {
        const item = await service.store.getInboxItem(parsed.data.itemId);
        if (!item || item.captainId !== captain.id || item.ownerId !== captain.ownerId) {
          throw new PierError('inbox_item_not_found', '未找到属于当前船长的收件箱条目。', 404);
        }
        await assertItemReadableByCaptain(acl, item);
        return { items: [toMcpInboxItemView(item)] };
      }

      const states = parsed.data.state
        ? [parsed.data.state]
        : (parsed.data.states ?? DEFAULT_LIST_STATES);
      const rawItems = await service.store.listInboxItems({
        captainId: captain.id,
        ownerId: captain.ownerId,
        states,
        limit: parsed.data.limit ?? 20,
      });

      const items: CaptainMcpInboxItemView[] = [];
      for (const item of rawItems) {
        if (item.state === 'open' && !isActionableOpenDecision(item)) continue;
        const matterAccess = await acl.checkMatterAccess(item.matterId, {
          checkMuted: item.state === 'open',
        });
        if (matterAccess !== 'ok') continue;
        if (!(await acl.canReadSession(item.sessionId))) continue;
        items.push(toMcpInboxItemView(item));
      }
      return { items };
    },
  };

  const resolveTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_resolve',
    title: 'Resolve Captain Inbox Item',
    description:
      'Deterministically settle a Captain inbox item with optimistic locking: dismiss (silent close, 0 messages to lead), archive_progress (silent archive + optional triage policy, 0 messages to lead), reopen (return delegated/snoozed item to user with note), or reply (authorized controlled delivery to origin lead).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'itemId'],
      properties: {
        action: { type: 'string', enum: ['dismiss', 'archive_progress', 'reply', 'reopen'] },
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        expectedVersion: { type: 'integer', minimum: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        learnScope: { type: 'string', enum: ['none', 'matter', 'category'] },
        note: { type: 'string', minLength: 1, maxLength: 500 },
        replyText: { type: 'string', minLength: 1, maxLength: 16000 },
        authorizationBasis: { type: 'string', minLength: 1, maxLength: 500 },
        requestId: { type: 'string', minLength: 1, maxLength: 64 },
        question: { type: 'string', minLength: 1, maxLength: 400 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxResolveInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_inbox_resolve 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      return resolveInboxItemForCaptain({
        service,
        captain,
        subject,
        input: parsed.data,
      });
    },
  };

  return [listTool, resolveTool];
}
