import { PierError, type Detail } from '@ai-pier/core';
import type {
  PierPluginServerHost,
  PluginSubject,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import { extractAssistantTextForTurn } from './collector-host-reads.ts';
import { isDefinitiveAccessDeniedError } from './escalation-card.ts';
import type {
  CaptainMattersClient,
  MattersRoutingCandidate,
  MattersRoutingEvidenceResponse,
} from './matters-client.ts';
import type {
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainInboxBucket,
  CaptainInboxItem,
  CaptainInboxPriority,
  CaptainInboxState,
  CaptainInstance,
} from './model.ts';
import { evaluateCaptainScope } from './scope.ts';
import type { CaptainService } from './service.ts';
import { inboxItemToDecisionCard } from './triage-pipeline.ts';

const DETAIL_SESSION_TURNS_WINDOW = 20;
const RESERVED_PIER_TAG_RE = /<(?=\/?pier-(?:peer-message|[a-z0-9-]+-events)(?=[\s/>]))/gi;
const INLINE_THINK_BLOCK_RE =
  /<(?:think|thinking|thought)\b[^>]*>[\s\S]*?<\/(?:think|thinking|thought)>/gi;
const UNCLOSED_THINK_BLOCK_RE = /<(?:think|thinking|thought)\b[^>]*>[\s\S]*$/i;

export type MatterAccessOutcome = 'ok' | 'isolated' | 'muted' | 'forbidden';

export interface SubjectInboxAcl {
  readonly topologyAvailable: boolean;
  readonly topology: ReadonlyMap<string, SessionTopologyInfo>;
  readonly mattersEnabled: boolean;
  checkMatterAccess(matterId: string, opts: { checkMuted: boolean }): Promise<MatterAccessOutcome>;
  loadMatterCandidate(matterId: string): Promise<MattersRoutingCandidate | null>;
  canReadSession(sessionId: string): Promise<boolean>;
  verifyLeadUnchanged(item: CaptainInboxItem): Promise<void>;
}

export interface MatterTopologyLineage {
  parentMatterId?: string;
  parentMatterTitle?: string;
  ancestorMatterIds: string[];
}

export interface CaptainInboxItemFullDetail {
  id: string;
  itemId: string;
  captainId: string;
  version: number;
  state: CaptainInboxState;
  bucket: CaptainInboxBucket;
  priority: CaptainInboxPriority;
  severity: CaptainDecisionSeverity;
  sourceKind: CaptainDecisionSourceKind;
  matterId: string;
  matterTitle: string;
  originSessionId: string;
  sessionId: string;
  sessionTitle?: string;
  sourceTurnId: string;
  sourceMessageId?: string;
  dedupeKey?: string;
  fullBody: string;
  fullBodySource: 'origin_session' | 'persisted_summary';
  summary: string;
  question: string;
  whyNeedsUser: string;
  evidence: string[];
  options: CaptainDecisionOption[];
  triageReason?: string;
  closeReason?: string;
  parentMatterId?: string;
  parentMatterTitle?: string;
  ancestorMatterIds: string[];
  snoozeUntil?: string;
  replyRequestId?: string;
  createdAt: string;
  updatedAt: string;
}

export interface LoadFullCaptainInboxItemDetailInput {
  host: PierPluginServerHost;
  subject: PluginSubject;
  item: CaptainInboxItem;
  topology?: ReadonlyMap<string, SessionTopologyInfo>;
  /**
   * When true, 401/403 from `/api/sessions/:id` rethrows `403 session_access_denied`
   * (fail-closed ACL), while 404/unavailable falls back to persisted `item.summary`.
   */
  enforceSessionReadAcl?: boolean;
}

export async function createSubjectInboxAcl(params: {
  host: PierPluginServerHost;
  matters: CaptainMattersClient;
  captain: CaptainInstance;
  subject: PluginSubject;
  request?: unknown;
}): Promise<SubjectInboxAcl> {
  const { host, matters, captain, subject, request } = params;
  let topologyAvailable = false;
  let topology: ReadonlyMap<string, SessionTopologyInfo> = new Map();
  if (typeof host.readSessionTopology === 'function') {
    topologyAvailable = true;
    try {
      topology = await host.readSessionTopology(
        request !== undefined ? { request } : { principal: { id: subject.id, role: subject.role } },
      );
    } catch (error) {
      console.warn(
        '[pier.captain] Inbox topology ACL lookup failed; failing closed:',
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
          '[pier.captain] Inbox matter ACL check failed; failing closed:',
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
    const pending =
      request !== undefined
        ? Promise.resolve(host.authorizeSession(request, 'read', sessionId)).catch((error) => {
            console.warn(
              '[pier.captain] Request session ACL check failed; failing closed:',
              error instanceof Error ? error.message : String(error),
            );
            return false;
          })
        : host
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
    if (decision.isolated || !decision.inScope || captain.scopeCorrupted) return 'isolated';
    if (opts.checkMuted && decision.muted) return 'muted';
    if (topologyAvailable && !authorizedMatterIds.has(matterId)) return 'forbidden';
    if (mattersEnabled && !(await loadMatterCandidate(matterId))) return 'forbidden';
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

  return {
    topologyAvailable,
    topology,
    mattersEnabled,
    checkMatterAccess,
    loadMatterCandidate,
    canReadSession,
    verifyLeadUnchanged,
  };
}

export async function assertMatterReadableByAcl(
  acl: SubjectInboxAcl,
  matterId: string,
): Promise<void> {
  const matterAccess = await acl.checkMatterAccess(matterId, { checkMuted: false });
  if (matterAccess === 'isolated') {
    throw new PierError('matter_isolated', '该事项已被隔离或超出当前船长作用域。', 403);
  }
  if (matterAccess !== 'ok') {
    throw new PierError('forbidden', '无权访问该原事项。', 403);
  }
}

export async function assertItemReadableByCaptain(
  acl: SubjectInboxAcl,
  item: CaptainInboxItem,
): Promise<void> {
  if (!(item.sourceKind === 'captain' && !item.matterId)) {
    await assertMatterReadableByAcl(acl, item.matterId);
  }
  if (!(await acl.canReadSession(item.sessionId))) {
    throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
  }
}

function stripInlineThinking(raw: string): string {
  return raw.replace(INLINE_THINK_BLOCK_RE, '').replace(UNCLOSED_THINK_BLOCK_RE, '').trim();
}

export function resolveMatterTopologyLineage(params: {
  topology: ReadonlyMap<string, SessionTopologyInfo>;
  matterId: string;
  sessionId?: string;
}): MatterTopologyLineage {
  const { topology, matterId, sessionId } = params;
  const direct = sessionId ? topology.get(sessionId) : undefined;
  let matched: SessionTopologyInfo | undefined =
    direct && direct.groupId === matterId ? direct : undefined;

  if (!matched) {
    for (const info of topology.values()) {
      if (info.groupId !== matterId) continue;
      if (info.role === 'lead' && !info.isManagedChild) {
        matched = info;
        break;
      }
      matched ??= info;
    }
  }

  const ancestorMatterIds = [
    ...new Set((matched?.ancestorGroupIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ];
  const parentMatterId = ancestorMatterIds[0];
  let parentMatterTitle: string | undefined;

  if (parentMatterId) {
    for (const info of topology.values()) {
      if (info.groupId !== parentMatterId || !info.groupTitle?.trim()) continue;
      if (info.role === 'lead' && !info.isManagedChild) {
        parentMatterTitle = info.groupTitle.trim();
        break;
      }
      parentMatterTitle ??= info.groupTitle.trim();
    }
  }

  return {
    ...(parentMatterId && { parentMatterId }),
    ...(parentMatterTitle && { parentMatterTitle }),
    ancestorMatterIds,
  };
}

async function resolveMissingParentTitle(
  host: PierPluginServerHost,
  subject: PluginSubject,
  parentMatterId: string,
): Promise<string | undefined> {
  if (host.workspace().sessionGroupingPluginId !== 'matters') return undefined;
  try {
    const res = await host.requestAs<MattersRoutingEvidenceResponse>(subject, {
      origin: 'automation',
      method: 'GET',
      url: `/api/matters/routing-evidence?matterIds=${encodeURIComponent(parentMatterId)}&limit=1`,
    });
    return res.candidates.find((c) => c.matterId === parentMatterId)?.title?.trim() || undefined;
  } catch (error) {
    console.warn(
      '[pier.captain] Failed to resolve parent matter title from routing-evidence:',
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

async function readTopologyIfMissing(
  host: PierPluginServerHost,
  subject: PluginSubject,
  provided?: ReadonlyMap<string, SessionTopologyInfo>,
): Promise<ReadonlyMap<string, SessionTopologyInfo>> {
  if (provided) return provided;
  if (typeof host.readSessionTopology !== 'function') return new Map();
  try {
    return await host.readSessionTopology({ principal: { id: subject.id, role: subject.role } });
  } catch (error) {
    console.warn(
      '[pier.captain] Inbox detail topology lookup failed; continuing without lineage metadata:',
      error instanceof Error ? error.message : String(error),
    );
    return new Map();
  }
}

function resolveStrictTurnId(item: CaptainInboxItem, detail: Detail): string | undefined {
  const raw = item.sourceTurnId?.trim();
  if (!raw) return undefined;
  if (
    item.sourceKind === 'escalation' ||
    raw.startsWith('escalation:') ||
    raw.startsWith('approval:') ||
    raw.startsWith('cursor:') ||
    raw.startsWith('captain:')
  ) {
    return undefined;
  }
  if (raw.startsWith('input:')) {
    const key = raw.slice('input:'.length);
    return detail.pendingQuestions?.find((q) => q.key === key)?.turnId?.trim() || undefined;
  }
  return raw;
}

/**
 * Loads the complete, untruncated detail of a single Captain inbox item.
 * Prefers reading `/api/sessions/:id` and extracting visible assistant text via
 * `extractAssistantTextForTurn` with strict turn matching (never borrowing unrelated turns,
 * stripping reasoning/commentary/provisional/`<think>`), falling back to full persisted
 * `item.summary` without 1200/2000-char clipping.
 */
export async function loadFullCaptainInboxItemDetail(
  input: LoadFullCaptainInboxItemDetailInput,
): Promise<CaptainInboxItemFullDetail> {
  const { host, subject, item, enforceSessionReadAcl = false } = input;
  const topology = await readTopologyIfMissing(host, subject, input.topology);
  const lineage = resolveMatterTopologyLineage({
    topology,
    matterId: item.matterId,
    sessionId: item.sessionId,
  });
  const parentMatterTitle =
    lineage.parentMatterTitle ??
    (lineage.parentMatterId
      ? await resolveMissingParentTitle(host, subject, lineage.parentMatterId)
      : undefined);

  const rawTurnId = item.sourceTurnId?.trim() ?? '';
  const skipTurnScrape =
    !rawTurnId ||
    item.sourceKind === 'escalation' ||
    rawTurnId.startsWith('escalation:') ||
    rawTurnId.startsWith('approval:') ||
    rawTurnId.startsWith('cursor:') ||
    rawTurnId.startsWith('captain:');

  let fullBody = '';
  let fullBodySource: 'origin_session' | 'persisted_summary' = 'persisted_summary';
  try {
    if (!skipTurnScrape || enforceSessionReadAcl) {
      const turnsWindow = skipTurnScrape ? 1 : DETAIL_SESSION_TURNS_WINDOW;
      const detail = await host.requestAs<Detail>(subject, {
        origin: 'automation',
        method: 'GET',
        url: `/api/sessions/${encodeURIComponent(item.sessionId)}?turns=${turnsWindow}`,
      });
      const strictTurnId = skipTurnScrape ? undefined : resolveStrictTurnId(item, detail);
      if (strictTurnId && detail.messages?.length) {
        const extracted = extractAssistantTextForTurn(detail.messages, strictTurnId, {
          strictTurn: true,
        });
        if (extracted) {
          fullBody = extracted;
          fullBodySource = 'origin_session';
        }
      }
    }
  } catch (error) {
    if (enforceSessionReadAcl && isDefinitiveAccessDeniedError(error)) {
      throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
    }
    console.warn(
      '[pier.captain] Origin session read unavailable during inbox detail load; falling back to persisted summary:',
      error instanceof Error ? error.message : String(error),
    );
  }

  if (!fullBody) {
    fullBody = stripInlineThinking(item.summary) || item.summary;
    fullBodySource = 'persisted_summary';
  }

  const card = inboxItemToDecisionCard(item);
  return {
    id: item.id,
    itemId: item.id,
    captainId: item.captainId,
    version: item.version,
    state: item.state,
    bucket: item.bucket,
    priority: item.priority,
    severity: card.severity,
    sourceKind: card.sourceKind,
    matterId: item.matterId,
    matterTitle: item.matterTitle,
    originSessionId: item.sessionId,
    sessionId: item.sessionId,
    ...(item.sessionTitle && { sessionTitle: item.sessionTitle }),
    sourceTurnId: item.sourceTurnId,
    ...(item.sourceMessageId && { sourceMessageId: item.sourceMessageId }),
    ...(item.dedupeKey && { dedupeKey: item.dedupeKey }),
    fullBody,
    fullBodySource,
    summary: item.summary,
    question: item.question?.trim() || card.question,
    whyNeedsUser: item.whyNeedsUser?.trim() || card.whyNeedsUser,
    evidence: item.evidence?.length ? [...item.evidence] : [...card.evidence],
    options: item.options?.length
      ? item.options.map((opt) => ({ ...opt }))
      : card.options.map((opt) => ({ ...opt })),
    ...(item.triageReason && { triageReason: item.triageReason }),
    ...(item.closeReason && { closeReason: item.closeReason }),
    ...(lineage.parentMatterId && { parentMatterId: lineage.parentMatterId }),
    ...(parentMatterTitle && { parentMatterTitle }),
    ancestorMatterIds: lineage.ancestorMatterIds,
    ...(item.snoozeUntil && { snoozeUntil: item.snoozeUntil }),
    ...(item.replyRequestId && { replyRequestId: item.replyRequestId }),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export async function getFullInboxItemDetailForActor(params: {
  service: CaptainService;
  captain: CaptainInstance;
  subject: PluginSubject;
  item: CaptainInboxItem;
  request?: unknown;
}): Promise<CaptainInboxItemFullDetail> {
  const { service, captain, subject, item, request } = params;
  const acl = await createSubjectInboxAcl({
    host: service.host,
    matters: service.matters,
    captain,
    subject,
    request,
  });
  if (!(item.sourceKind === 'captain' && !item.matterId)) {
    await assertMatterReadableByAcl(acl, item.matterId);
  }
  if (request !== undefined && !(await acl.canReadSession(item.sessionId))) {
    throw new PierError('session_access_denied', '无权访问该事项原会话。', 403);
  }
  return loadFullCaptainInboxItemDetail({
    host: service.host,
    subject,
    item,
    topology: acl.topology,
    enforceSessionReadAcl: request === undefined,
  });
}

export function findLeadSessionInTopology(
  topology: ReadonlyMap<string, SessionTopologyInfo>,
  matterId: string,
  excludeSessionId: string,
): { sessionId: string; title: string } | undefined {
  for (const [sessionId, info] of topology.entries()) {
    if (sessionId === excludeSessionId) continue;
    if (info.groupId !== matterId || info.role !== 'lead' || info.isManagedChild) continue;
    return { sessionId, title: info.groupTitle?.trim() || matterId };
  }
  return undefined;
}

export function buildCaptainHandoffBody(params: {
  detail: CaptainInboxItemFullDetail;
  targetMatterId: string;
  targetMatterTitle: string;
  note?: string;
}): string {
  const { detail, targetMatterId, targetMatterTitle, note } = params;
  const optionLines = detail.options.map(
    (opt, idx) =>
      `  ${idx + 1}. ${opt.recommended ? '[推荐] ' : ''}${opt.label}（id=${opt.id}）${opt.effect ? ` — ${opt.effect}` : ''}`,
  );
  return [
    '[船长收件箱转交]',
    `该待决策条目已由船长转交给目标事项「${targetMatterTitle}」（${targetMatterId}）统筹处理，原卡片将在送达后静默关闭。`,
    '',
    '【来源条目元数据】',
    `- itemId: ${detail.itemId}`,
    `- originMatterId: ${detail.matterId}`,
    `- originMatterTitle: ${detail.matterTitle}`,
    `- originSessionId: ${detail.originSessionId}`,
    `- sourceTurnId: ${detail.sourceTurnId}`,
    `- sourceKind: ${detail.sourceKind}（severity: ${detail.severity}）`,
    ...(detail.triageReason ? [`- triageReason: ${detail.triageReason}`] : []),
    ...(detail.parentMatterId
      ? [
          `- parentMatterId: ${detail.parentMatterId}${detail.parentMatterTitle ? `（${detail.parentMatterTitle}）` : ''}`,
        ]
      : []),
    '',
    '【待处理问题与候选选项】',
    `- 问题：${detail.question}`,
    `- 原因：${detail.whyNeedsUser}`,
    ...(optionLines.length ? ['- 候选选项：', ...optionLines] : []),
    ...(detail.evidence.length ? ['- 关键证据：', ...detail.evidence.map((l) => `  - ${l}`)] : []),
    ...(note?.trim() ? ['', `【转交附言】\n${note.trim()}`] : []),
    '',
    '【原会话完整正文】',
    detail.fullBody,
  ]
    .join('\n')
    .replace(RESERVED_PIER_TAG_RE, '&lt;');
}
