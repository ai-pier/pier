import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { PierError, type Detail } from '@ai-pier/core';
import type { PluginSubject } from '@ai-pier/core/plugin';
import { loadRequestAclContext } from './acl-filter.ts';
import { recordInboxDismissLedger, recordInboxRaiseLedger } from './digest-ledger.ts';
import { assertMatterReadableByAcl, createSubjectInboxAcl } from './inbox-detail-loader.ts';
import { cleanMarkdownPreservingLinks, cleanMarkdownText } from './markdown-text.ts';
import type {
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainInboxItem,
  CaptainInboxPriority,
  CaptainInstance,
} from './model.ts';
import { containsSensitiveToken, sanitizeRichCardText } from './redaction.ts';
import { captainIdPattern } from './schemas.ts';
import { evaluateCaptainScope, evaluateStandaloneSessionScope } from './scope.ts';
import type { CaptainService } from './service.ts';

const captainInboxCreateOptionObjectSchema = z.strictObject({
  id: z.string().trim().min(1).max(64).optional(),
  label: z.string().trim().min(1).max(120),
  effect: z.string().trim().min(1).max(200).optional(),
  recommended: z.boolean().optional(),
  action: z.enum(['reply', 'dismiss']).optional(),
});

const captainInboxCreateOptionSchema = z.union([
  z.string().trim().min(1).max(120),
  captainInboxCreateOptionObjectSchema,
]);

const captainInboxCreateBaseShape = {
  question: z.string().trim().min(1).max(400),
  whyNeedsUser: z.string().trim().min(1).max(600).optional(),
  evidence: z.array(z.string().trim().min(1).max(600)).max(8).optional(),
  severity: z.enum(['urgent', 'decision', 'attention']).default('decision'),
  options: z.array(captainInboxCreateOptionSchema).max(6).optional(),
  matterId: z.string().trim().min(1).max(128).optional(),
  sessionId: z.string().trim().min(1).max(200).optional(),
  sourceMessageId: z.string().trim().min(1).max(128).optional(),
  sourceTurnId: z.string().trim().min(1).max(128).optional(),
  dedupeKey: z.string().trim().min(1).max(128).optional(),
};

export const captainInboxCreateMcpInputSchema = z.strictObject(captainInboxCreateBaseShape);

export const captainInboxCreateHttpBodySchema = z.strictObject({
  ...captainInboxCreateBaseShape,
  captainId: z.string().regex(captainIdPattern).optional(),
});

export type CaptainInboxCreateMcpInput = z.infer<typeof captainInboxCreateMcpInputSchema>;
export type CaptainInboxCreateHttpBody = z.infer<typeof captainInboxCreateHttpBodySchema>;

function severityToPriority(severity: CaptainDecisionSeverity): CaptainInboxPriority {
  if (severity === 'urgent') return 'urgent';
  if (severity === 'attention') return 'normal';
  return 'high';
}

function normalizeCreateOptions(
  rawOptions: CaptainInboxCreateMcpInput['options'],
): CaptainDecisionOption[] {
  if (!rawOptions?.length) return [];
  const usedIds = new Set<string>();
  const normalized: CaptainDecisionOption[] = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const entry = rawOptions[i]!;
    if (typeof entry === 'string') {
      const label = cleanMarkdownText(entry) || entry.trim();
      if (!label) continue;
      let id = `opt-${i + 1}`;
      while (usedIds.has(id)) id = `${id}-${i + 1}`;
      usedIds.add(id);
      normalized.push({ id, label, action: 'reply' });
      continue;
    }
    const label = cleanMarkdownText(entry.label) || entry.label.trim();
    if (!label) continue;
    let id = entry.id?.trim() || `opt-${i + 1}`;
    while (usedIds.has(id)) id = `${id}-${i + 1}`;
    usedIds.add(id);
    const effect = entry.effect
      ? cleanMarkdownText(entry.effect) || entry.effect.trim()
      : undefined;
    normalized.push({
      id,
      label,
      ...(effect && { effect }),
      ...(entry.recommended === true && { recommended: true }),
      action: entry.action ?? 'reply',
    });
  }
  return normalized;
}

function normalizeCreateEvidence(rawEvidence: readonly string[] | undefined): string[] {
  if (!rawEvidence?.length) return [];
  const out: string[] = [];
  for (const raw of rawEvidence) {
    const cleaned = cleanMarkdownPreservingLinks(raw);
    if (!cleaned || containsSensitiveToken(cleaned)) continue;
    const bounded = cleaned.length > 600 ? `${cleaned.slice(0, 599)}…` : cleaned;
    if (!out.includes(bounded)) out.push(bounded);
  }
  return out;
}

export function formatCaptainSelfCardReply(params: {
  cardQuestion: string;
  selectedOption?: CaptainDecisionOption;
  customReply: string;
}): { outboundText: string; receiptNote: string } {
  const { cardQuestion, selectedOption, customReply } = params;
  const shortTitle = cleanMarkdownText(cardQuestion).slice(0, 60) || '船长待办';
  let body: string;
  let receiptNote: string;
  if (selectedOption && customReply) {
    body = `${selectedOption.label}\n\n${customReply}`;
    receiptNote = `已选择「${selectedOption.label}」并发送给船长继续处理`;
  } else if (selectedOption) {
    body = selectedOption.effect
      ? `${selectedOption.label}（${selectedOption.effect}）`
      : selectedOption.label;
    receiptNote = `已选择「${selectedOption.label}」并发送给船长继续处理`;
  } else {
    body = customReply;
    receiptNote = `已就「${shortTitle}」回复船长`;
  }
  return {
    outboundText: `[回复待我处理卡片：${shortTitle}]\n${body}`,
    receiptNote,
  };
}

export async function verifyMatterDeliveryAcl(params: {
  host: CaptainService['host'];
  req: unknown;
  captain: CaptainInstance;
  item: CaptainInboxItem;
  mode: 'lead' | 'delegate';
}): Promise<string> {
  const { host, req, captain, item, mode } = params;
  const acl = await loadRequestAclContext(host, req);
  const ancestors = acl.ancestorIdsByMatter.get(item.matterId) ?? [];
  const scope = evaluateCaptainScope(
    captain.scope,
    item.matterId,
    ancestors,
    captain.scopeCorrupted,
  );
  if (scope.isolated || captain.scopeCorrupted) {
    throw new PierError(
      'matter_isolated',
      mode === 'delegate'
        ? '该事项已被完全隔离，禁止交由船长核查。'
        : '该事项已被完全隔离，禁止原地回复。',
      403,
    );
  }
  if (acl.topologyAvailable && !acl.authorizedMatterIds.has(item.matterId)) {
    throw new PierError('forbidden', '无权访问该原事项。', 403);
  }

  if (mode === 'delegate') {
    if (!(await host.authorizeSession(req, 'read', item.sessionId))) {
      throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
    }
    if (!captain.sessionId) {
      throw new PierError('captain_not_started', '船长会话尚未启动，无法交给船长甄别。', 409);
    }
    if (!(await host.authorizeSession(req, 'reply', captain.sessionId))) {
      throw new PierError('session_access_denied', '无权向船长会话发送甄别委托。', 403);
    }
    return captain.sessionId;
  }

  if (typeof host.readSessionTopology === 'function') {
    const topo = (await host.readSessionTopology({ request: req })).get(item.sessionId);
    if (!topo || topo.groupId !== item.matterId || topo.role !== 'lead') {
      throw new PierError(
        'lead_session_changed',
        '原事项主控已变更或失效，请前往事项确认后再回复。',
        409,
      );
    }
  }
  if (!(await host.authorizeSession(req, 'reply', item.sessionId))) {
    throw new PierError('session_access_denied', '无权向该事项主控发送回复。', 403);
  }
  return item.sessionId;
}

export async function verifyCaptainSelfReplyAcl(params: {
  host: CaptainService['host'];
  matters?: CaptainService['matters'];
  req: unknown;
  captain: CaptainInstance;
  item: CaptainInboxItem;
}): Promise<string> {
  const { host, req, captain, item } = params;
  if (captain.scopeCorrupted) {
    throw new PierError('matter_isolated', '当前船长作用域异常，禁止发送回复。', 403);
  }
  if (!captain.sessionId) {
    throw new PierError('captain_not_started', '船长会话尚未启动，无法接收卡片回复。', 409);
  }
  if (item.matterId) {
    let ancestors: readonly string[] = [];
    if (typeof host.readSessionTopology === 'function') {
      try {
        const topology = await host.readSessionTopology({ request: req });
        for (const info of topology.values()) {
          if (info.groupId === item.matterId && info.ancestorGroupIds?.length) {
            ancestors = info.ancestorGroupIds;
            break;
          }
        }
      } catch (err) {
        console.warn(
          '[pier.captain] Topology lookup failed during self-card reply ACL check:',
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const scope = evaluateCaptainScope(
      captain.scope,
      item.matterId,
      ancestors,
      captain.scopeCorrupted,
    );
    if (scope.isolated) {
      throw new PierError('matter_isolated', '关联事项已被隔离，禁止回复。', 403);
    }
  }
  if (!(await host.authorizeSession(req, 'reply', captain.sessionId))) {
    throw new PierError('session_access_denied', '无权向船长会话发送回复。', 403);
  }
  return captain.sessionId;
}

export async function dismissInboxByOption(params: {
  store: CaptainService['store'];
  emitInboxUpdated: (
    ownerId: string,
    item: CaptainInboxItem,
    options?: { sessionId?: string; extra?: Record<string, unknown> },
  ) => Promise<void>;
  ownerId: string;
  captain: CaptainInstance;
  item: CaptainInboxItem;
  option: CaptainDecisionOption;
  expectedVersion?: number;
}): Promise<{ ok: true; receiptNote: string; item: CaptainInboxItem }> {
  const { store, emitInboxUpdated, ownerId, captain, item, option } = params;
  const version = params.expectedVersion ?? item.version;
  if (item.replyRequestId) {
    throw new PierError('version_conflict', '该条目正在投递回复，暂无法静默关闭。', 409);
  }
  const cleanOpt = cleanMarkdownText(option.label).slice(0, 80) || option.id;
  const updated = await store.updateInboxState(item.id, captain.id, version, {
    state: 'dismissed',
    replyRequestId: null,
    closeReason: `user_dismiss_option:${cleanOpt}`,
  });
  if (!updated) throw new PierError('version_conflict', '该待拍板条目已被处理或版本冲突。', 409);
  await recordInboxDismissLedger({
    store,
    ownerId,
    item: updated,
    actor: 'user',
    optionLabel: cleanOpt,
  });
  await emitInboxUpdated(ownerId, updated, {
    extra: { dismissed: true, optionId: option.id },
  });
  return {
    ok: true,
    receiptNote: `已阅关闭「${cleanOpt}」`,
    item: updated,
  };
}

export async function createCaptainSelfInboxItemForActor(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  input: CaptainInboxCreateMcpInput;
  createdBy: 'captain_mcp' | 'user_http';
  request?: unknown;
}): Promise<{ item: CaptainInboxItem; created: boolean; updated: boolean }> {
  const { service, captain, subject, input, createdBy, request } = params;
  if (captain.scopeCorrupted) {
    throw new PierError('forbidden', '当前船长作用域异常，无法创建待处理卡片。', 403);
  }
  if (!captain.sessionId) {
    throw new PierError('captain_not_started', '船长会话尚未启动，无法创建待处理卡片。', 409);
  }

  let matterId = '';
  let matterTitle = captain.name.trim() || '船长';
  let cardSessionId = captain.sessionId;
  let cardSessionTitle = captain.name;

  const targetSessionId =
    input.sessionId && input.sessionId !== captain.sessionId ? input.sessionId : undefined;

  if (input.matterId || targetSessionId) {
    const acl = await createSubjectInboxAcl({
      host: service.host,
      matters: service.matters,
      captain,
      subject,
      request,
    });
    if (input.matterId) {
      await assertMatterReadableByAcl(acl, input.matterId);
      matterId = input.matterId;
      const candidate = acl.mattersEnabled ? await acl.loadMatterCandidate(matterId) : null;
      if (candidate?.title?.trim()) {
        matterTitle = candidate.title.trim();
      } else {
        for (const info of acl.topology.values()) {
          if (info.groupId === matterId && info.groupTitle?.trim()) {
            matterTitle = info.groupTitle.trim();
            break;
          }
        }
        if (matterTitle === (captain.name.trim() || '船长')) matterTitle = matterId;
      }
    }
    if (targetSessionId) {
      if (
        request !== undefined &&
        !(await service.host.authorizeSession(request, 'read', targetSessionId))
      ) {
        throw new PierError('session_access_denied', '无权关联目标会话。', 403);
      }
      const topo = acl.topology.get(targetSessionId);
      if (topo?.groupId) {
        if (matterId && topo.groupId !== matterId) {
          throw new PierError('invalid_request', '目标会话与指定事项不匹配。', 400);
        }
        await assertMatterReadableByAcl(acl, topo.groupId);
        if (!matterId) {
          matterId = topo.groupId;
          matterTitle = topo.groupTitle?.trim() || topo.groupId;
        }
      } else {
        const standalone = evaluateStandaloneSessionScope(
          captain.scope,
          targetSessionId,
          captain.scopeCorrupted,
        );
        if (!standalone.allowed) {
          throw new PierError('matter_isolated', '目标独立会话已被静音或未开启独立会话代理。', 403);
        }
      }
      let targetDetail: Detail;
      try {
        targetDetail = await service.host.requestAs<Detail>(subject, {
          origin: 'automation',
          method: 'GET',
          url: `/api/sessions/${encodeURIComponent(targetSessionId)}?turns=1`,
        });
      } catch (err) {
        if (err instanceof PierError && (err.status === 403 || err.status === 404)) {
          throw new PierError('session_access_denied', '目标会话不存在或无权访问。', err.status);
        }
        throw err;
      }
      cardSessionId = targetSessionId;
      cardSessionTitle =
        targetDetail.session?.customTitle?.trim() ||
        targetDetail.session?.title?.trim() ||
        targetSessionId;
      if (!matterId) {
        matterTitle = cardSessionTitle;
      }
    }
  } else {
    const canReadCaptainSession =
      request !== undefined
        ? await service.host.authorizeSession(request, 'read', captain.sessionId)
        : true;
    if (!canReadCaptainSession) {
      throw new PierError('session_access_denied', '无权访问船长会话。', 403);
    }
  }

  const question = sanitizeRichCardText(input.question, 400, '').trim();
  if (!question) {
    throw new PierError('invalid_request', 'question 不能为空或仅包含敏感凭据。', 400);
  }
  const whyNeedsUser = input.whyNeedsUser
    ? sanitizeRichCardText(input.whyNeedsUser, 600, '').trim() || undefined
    : undefined;
  const evidence = normalizeCreateEvidence(input.evidence);
  const options = normalizeCreateOptions(input.options);
  const summaryParts = [question, whyNeedsUser, ...evidence].filter(Boolean);
  const summary = summaryParts.join('\n').slice(0, 16_000);

  const result = await service.store.upsertSelfInboxItem({
    id: randomUUID(),
    captainId: captain.id,
    ownerId: captain.ownerId,
    matterId,
    matterTitle,
    sessionId: cardSessionId,
    sessionTitle: cardSessionTitle,
    ...(input.sourceTurnId && { sourceTurnId: input.sourceTurnId }),
    ...(input.sourceMessageId && { sourceMessageId: input.sourceMessageId }),
    ...(input.dedupeKey && { dedupeKey: input.dedupeKey }),
    priority: severityToPriority(input.severity),
    severity: input.severity,
    question,
    ...(whyNeedsUser && { whyNeedsUser }),
    evidence,
    options,
    summary,
  });

  await recordInboxRaiseLedger({
    store: service.store,
    captain,
    item: result.item,
    actor: createdBy === 'captain_mcp' ? 'captain' : 'user',
    whyNeedsUser,
    updated: result.updated,
  });

  await service.inbox.emitInboxUpdated(captain.ownerId, result.item, {
    sessionId: captain.sessionId,
    extra: {
      createdBy,
      sourceKind: 'captain',
      created: result.created,
      updated: result.updated,
      ...(result.item.dedupeKey && { dedupeKey: result.item.dedupeKey }),
    },
  });

  return result;
}
