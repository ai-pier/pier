import { randomUUID } from 'node:crypto';
import { PierError } from '@ai-pier/core';
import type { PluginAgentToolDefinition, PluginSubject } from '@ai-pier/core/plugin';
import { toMcpInboxItemView, type CaptainMcpInboxItemView } from './delegate-prompt.ts';
import {
  recordInboxCaptainReplyLedger,
  recordInboxDismissLedger,
  recordInboxReopenLedger,
  recordInboxSnoozeLedger,
} from './digest-ledger.ts';
import { resolveTrustedMcpCaptain } from './identity.ts';
import {
  assertItemReadableByCaptain,
  assertMatterReadableByAcl,
  createSubjectInboxAcl,
  getFullInboxItemDetailForActor,
} from './inbox-detail-loader.ts';
import type { CaptainInboxItem, CaptainInboxState, CaptainInstance } from './model.ts';
import { sanitizeProjectionText } from './redaction.ts';
import {
  assertMutableInboxItem,
  CAPTAIN_INBOX_BATCH_MAX_ITEMS,
  captainInboxBatchMcpInputSchema,
  captainInboxGetInputSchema,
  captainInboxHandoffMcpInputSchema,
  captainInboxListGovernanceInputSchema,
  captainInboxResolveGovernanceInputSchema,
  DEFAULT_INBOX_LIST_STATES,
  REOPENABLE_INBOX_STATES,
  RESOLVABLE_INBOX_STATES,
  type CaptainInboxResolveGovernanceInput,
  type ReopenInboxBody,
} from './schemas-inbox-governance.ts';
import type { CaptainService } from './service.ts';
import {
  executeCaptainInboxBatch,
  formatMcpHandoffResult,
  handoffInboxItemForActor,
} from './tools-inbox-actions.ts';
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

export async function reopenInboxItemForActor(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  item: CaptainInboxItem;
  input: ReopenInboxBody;
  resolvedBy: 'captain_mcp' | 'user_http';
  request?: unknown;
}): Promise<{ item: CaptainInboxItem; note?: string }> {
  const { service, captain, subject, item, input, resolvedBy, request } = params;
  const acl = await createSubjectInboxAcl({
    host: service.host,
    matters: service.matters,
    captain,
    subject,
    request,
  });
  await assertItemReadableByCaptain(acl, item);
  const expectedVersion = assertMutableInboxItem(
    item,
    input.expectedVersion,
    REOPENABLE_INBOX_STATES,
    '退回待处理',
  );

  const cleanNote = input.note ? sanitizeProjectionText(input.note, 220, '') : '';
  const cleanQuestion = input.question ? sanitizeProjectionText(input.question, 400, '') : '';
  const prefix = resolvedBy === 'captain_mcp' ? 'captain_reopen' : 'user_reopen';
  const updated = await service.store.updateInboxState(item.id, captain.id, expectedVersion, {
    state: 'open',
    snoozeUntil: null,
    replyRequestId: null,
    closeReason: cleanNote ? `${prefix}:${cleanNote}` : null,
    ...(cleanQuestion && { question: cleanQuestion }),
  });
  if (!updated) throw new PierError('version_conflict', '该收件箱条目版本冲突。', 409);
  await recordInboxReopenLedger({
    store: service.store,
    ownerId: captain.ownerId,
    item: updated,
    actor: resolvedBy === 'captain_mcp' ? 'captain' : 'user',
    note: cleanNote || undefined,
    question: cleanQuestion || undefined,
  });
  await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
    extra: { resolvedBy, reopened: true },
  });
  return { item: updated, ...(cleanNote && { note: cleanNote }) };
}

async function resolveInboxItemForCaptain(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  input: CaptainInboxResolveGovernanceInput;
}): Promise<Record<string, unknown>> {
  const { service, captain, subject, input } = params;
  const { store } = service;
  const item = await store.getInboxItem(input.itemId);
  if (!item || item.captainId !== captain.id || item.ownerId !== captain.ownerId) {
    throw new PierError('inbox_item_not_found', '未找到属于当前船长的收件箱条目。', 404);
  }

  if (input.action === 'reopen') {
    const { item: reopened, note } = await reopenInboxItemForActor({
      service,
      captain,
      subject,
      item,
      input: {
        expectedVersion: input.expectedVersion,
        note: input.note,
        question: input.question,
      },
      resolvedBy: 'captain_mcp',
    });
    return {
      ok: true,
      action: 'reopen',
      item: toMcpInboxItemView(reopened),
      ...(note && { note }),
    };
  }

  const acl = await createSubjectInboxAcl({
    host: service.host,
    matters: service.matters,
    captain,
    subject,
  });
  await assertItemReadableByCaptain(acl, item);

  if (input.action === 'dismiss') {
    const expectedVersion = assertMutableInboxItem(
      item,
      input.expectedVersion,
      RESOLVABLE_INBOX_STATES,
      '关闭',
    );
    const closeReason = input.reason
      ? `captain_dismiss:${sanitizeProjectionText(input.reason, 200, 'dismissed')}`
      : 'captain_dismiss:verified_no_action';
    const updated = await store.updateInboxState(item.id, captain.id, expectedVersion, {
      state: 'dismissed',
      replyRequestId: null,
      closeReason,
    });
    if (!updated) throw new PierError('version_conflict', '该收件箱条目版本冲突。', 409);
    await recordInboxDismissLedger({
      store,
      ownerId: captain.ownerId,
      item: updated,
      actor: 'captain',
      reason: input.reason,
    });
    await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
      extra: { resolvedBy: 'captain_mcp' },
    });
    return { ok: true, action: 'dismiss', item: toMcpInboxItemView(updated) };
  }

  if (input.action === 'archive_progress') {
    const expectedVersion = assertMutableInboxItem(
      item,
      input.expectedVersion,
      RESOLVABLE_INBOX_STATES,
      '归档进展',
    );
    const closeReason = input.reason
      ? `captain_archive:${sanitizeProjectionText(input.reason, 200, 'archived')}`
      : 'captain_archive:progress_update';
    const { item: archived, policy } = await service.inbox.archiveItemToDigest({
      ownerId: captain.ownerId,
      item,
      expectedVersion,
      learnScope: input.learnScope,
      actor: 'captain',
      reason: input.reason,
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

  if (input.action === 'snooze') {
    const expectedVersion = assertMutableInboxItem(
      item,
      input.expectedVersion,
      RESOLVABLE_INBOX_STATES,
      '暂缓',
    );
    let snoozeUntil: string;
    if (input.until !== undefined) {
      const untilMs = Date.parse(input.until);
      if (!Number.isFinite(untilMs) || untilMs <= Date.now()) {
        throw new PierError('invalid_request', 'snooze 的 until 时间必须晚于当前时间。', 400);
      }
      snoozeUntil = new Date(untilMs).toISOString();
    } else {
      snoozeUntil = new Date(Date.now() + (input.durationMinutes ?? 60) * 60_000).toISOString();
    }
    const closeReason = input.reason
      ? `captain_snooze:${sanitizeProjectionText(input.reason, 200, 'snoozed')}`
      : undefined;
    const updated = await store.updateInboxState(item.id, captain.id, expectedVersion, {
      state: 'snoozed',
      snoozeUntil,
      replyRequestId: null,
      ...(closeReason !== undefined && { closeReason }),
    });
    if (!updated) throw new PierError('version_conflict', '该收件箱条目版本冲突。', 409);
    await recordInboxSnoozeLedger({
      store,
      ownerId: captain.ownerId,
      item: updated,
      actor: 'captain',
      snoozeUntil,
      reason: input.reason,
    });
    await service.inbox.emitInboxUpdated(captain.ownerId, updated, {
      extra: { resolvedBy: 'captain_mcp', snoozed: true, snoozeUntil },
    });
    return { ok: true, action: 'snooze', item: toMcpInboxItemView(updated), snoozeUntil };
  }

  const expectedVersion = input.expectedVersion ?? item.version;
  if (input.expectedVersion !== undefined && input.expectedVersion !== item.version) {
    throw new PierError('version_conflict', '该收件箱条目版本已变更，请先重新查询。', 409);
  }
  if (!RESOLVABLE_INBOX_STATES.has(item.state)) {
    throw new PierError('invalid_inbox_state', `当前状态 ${item.state} 不支持回复原主控。`, 409);
  }
  if (item.sourceKind === 'captain') {
    throw new PierError(
      'invalid_request',
      '船长自提卡片不支持由船长通过 reply 回复自身，请使用 dismiss 静默关闭。',
      400,
    );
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
  await recordInboxCaptainReplyLedger({
    store,
    ownerId: captain.ownerId,
    item: replied,
    authorizationBasis: input.authorizationBasis,
    replyText: input.replyText,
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
      'Read-only ACL-scoped list of this Captain’s inbox items (defaults to open, delegated, and snoozed) with optional matterId filter, sanitized question, options, summary, and context.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        matterId: { type: 'string', minLength: 1, maxLength: 128 },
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
      const parsed = captainInboxListGovernanceInputSchema.safeParse(rawInput ?? {});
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
        if (parsed.data.matterId && item.matterId !== parsed.data.matterId) {
          return { items: [] };
        }
        return { items: [toMcpInboxItemView(item)] };
      }

      if (parsed.data.matterId) {
        await assertMatterReadableByAcl(acl, parsed.data.matterId);
      }

      const states = parsed.data.state
        ? [parsed.data.state]
        : (parsed.data.states ?? DEFAULT_INBOX_LIST_STATES);
      const limit = parsed.data.limit ?? 20;
      const rawItems = await service.store.listInboxItems({
        captainId: captain.id,
        ownerId: captain.ownerId,
        states,
        limit: parsed.data.matterId ? 200 : limit,
      });

      const items: CaptainMcpInboxItemView[] = [];
      for (const item of rawItems) {
        if (items.length >= limit) break;
        if (parsed.data.matterId && item.matterId !== parsed.data.matterId) continue;
        if (item.state === 'open' && !isActionableOpenDecision(item)) continue;
        if (!(item.sourceKind === 'captain' && !item.matterId)) {
          const matterAccess = await acl.checkMatterAccess(item.matterId, {
            checkMuted: item.state === 'open',
          });
          if (matterAccess !== 'ok') continue;
        }
        if (!(await acl.canReadSession(item.sessionId))) continue;
        items.push(toMcpInboxItemView(item));
      }
      return { items };
    },
  };

  const getTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_get',
    title: 'Get Full Captain Inbox Item Detail',
    description:
      'Read-only ACL-scoped lookup of a single Captain inbox item returning the complete untruncated visible assistant body (thinking/reasoning stripped), full evidence, options, question, metadata, and parent/ancestor matter topology.',
    access: 'read',
    annotations: { readOnlyHint: true },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['itemId'],
      properties: {
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxGetInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError('invalid_request', 'captain_inbox_get 参数无效。', 400);
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: false,
      });
      const item = await service.store.getInboxItem(parsed.data.itemId);
      if (!item || item.captainId !== captain.id || item.ownerId !== captain.ownerId) {
        throw new PierError('inbox_item_not_found', '未找到属于当前船长的收件箱条目。', 404);
      }
      const detail = await getFullInboxItemDetailForActor({
        service,
        captain,
        subject,
        item,
      });
      return { item: detail };
    },
  };

  const resolveTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_resolve',
    title: 'Resolve Captain Inbox Item',
    description:
      'Deterministically settle a Captain inbox item with optimistic locking: dismiss (silent close, 0 messages to lead), archive_progress (silent archive + optional triage policy, 0 messages to lead), snooze (silent defer with durationMinutes or ISO-8601 until, 0 messages to lead), reopen (return delegated/snoozed item to user with note), or reply (authorized controlled delivery to origin lead).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action', 'itemId'],
      properties: {
        action: {
          type: 'string',
          enum: ['dismiss', 'archive_progress', 'reply', 'reopen', 'snooze'],
        },
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        expectedVersion: { type: 'integer', minimum: 1 },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        learnScope: { type: 'string', enum: ['none', 'matter', 'category'] },
        note: { type: 'string', minLength: 1, maxLength: 500 },
        replyText: { type: 'string', minLength: 1, maxLength: 16000 },
        authorizationBasis: { type: 'string', minLength: 1, maxLength: 500 },
        requestId: { type: 'string', minLength: 1, maxLength: 64 },
        question: { type: 'string', minLength: 1, maxLength: 400 },
        durationMinutes: { type: 'integer', minimum: 1, maximum: 10080 },
        until: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxResolveGovernanceInputSchema.safeParse(rawInput);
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
      return resolveInboxItemForCaptain({ service, captain, subject, input: parsed.data });
    },
  };

  const batchTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_batch',
    title: 'Batch Settle Captain Inbox Items',
    description:
      'Silently batch-settle up to 50 inbox items by itemIds or matterId using dismiss or archive_progress with strict ACL and optimistic-lock checks (0 messages sent to origin leads; skips items with inflight replies).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['dismiss', 'archive_progress'] },
        itemIds: {
          type: 'array',
          minItems: 1,
          maxItems: CAPTAIN_INBOX_BATCH_MAX_ITEMS,
          items: { type: 'string', minLength: 1, maxLength: 128 },
        },
        matterId: { type: 'string', minLength: 1, maxLength: 128 },
        states: {
          type: 'array',
          minItems: 1,
          maxItems: 8,
          items: { type: 'string', enum: [...INBOX_STATE_ENUM] },
        },
        reason: { type: 'string', minLength: 1, maxLength: 500 },
        learnScope: { type: 'string', enum: ['none', 'matter', 'category'] },
        note: { type: 'string', minLength: 1, maxLength: 500 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxBatchMcpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_inbox_batch 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      return executeCaptainInboxBatch({
        service,
        ownerId: captain.ownerId,
        subject,
        captains: [captain],
        restrictedCaptainId: captain.id,
        input: parsed.data,
        resolvedBy: 'captain_mcp',
      });
    },
  };

  const handoffTool: PluginAgentToolDefinition = {
    name: 'captain_inbox_handoff',
    title: 'Atomically Handoff Captain Inbox Item',
    description:
      'Atomically deliver full inbox context via canonical <pier-peer-message> envelope to an active parent Matter lead (target=parent) or another authorized Matter lead (target=matter), then silently dismiss this inbox card upon confirmed delivery (0 messages to origin lead; fail-closed on delivery failure).',
    access: 'read-write',
    annotations: { readOnlyHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['itemId', 'target'],
      properties: {
        itemId: { type: 'string', minLength: 1, maxLength: 128 },
        target: { type: 'string', enum: ['parent', 'matter'] },
        targetMatterId: { type: 'string', minLength: 1, maxLength: 128 },
        expectedVersion: { type: 'integer', minimum: 1 },
        note: { type: 'string', minLength: 1, maxLength: 2000 },
        requestId: { type: 'string', minLength: 1, maxLength: 64 },
      },
    },
    async handler(rawInput, ctx) {
      const parsed = captainInboxHandoffMcpInputSchema.safeParse(rawInput);
      if (!parsed.success) {
        throw new PierError(
          'invalid_request',
          `captain_inbox_handoff 参数无效：${parsed.error.issues[0]?.message ?? 'schema mismatch'}`,
          400,
        );
      }
      const { captain, subject } = await resolveTrustedMcpCaptain({
        store: service.store,
        callerSessionId: ctx.callerSessionId,
        access: ctx.access,
        requireWrite: true,
      });
      const item = await service.store.getInboxItem(parsed.data.itemId);
      if (!item || item.captainId !== captain.id || item.ownerId !== captain.ownerId) {
        throw new PierError('inbox_item_not_found', '未找到属于当前船长的收件箱条目。', 404);
      }
      const result = await handoffInboxItemForActor({
        service,
        captain,
        subject,
        item,
        input: {
          target: parsed.data.target,
          targetMatterId: parsed.data.targetMatterId,
          expectedVersion: parsed.data.expectedVersion,
          note: parsed.data.note,
          requestId: parsed.data.requestId,
        },
        origin: 'automation',
        resolvedBy: 'captain_mcp',
      });
      return formatMcpHandoffResult(result);
    },
  };

  return [listTool, getTool, resolveTool, batchTool, handoffTool];
}
