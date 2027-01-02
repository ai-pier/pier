import { randomUUID } from 'node:crypto';
import { stripPoliteClosingQuestions } from './inbox-rules.ts';
import type {
  CaptainDecisionOption,
  CaptainDigestAction,
  CaptainDigestActor,
  CaptainDigestEntry,
  CaptainDigestEntryKind,
  CaptainInboxItem,
  CaptainInstance,
} from './model.ts';
import {
  containsSensitiveToken,
  sanitizeProjectionText,
  sanitizeRichCardText,
} from './redaction.ts';
import type { CaptainStore } from './store/contract.ts';

export const LEDGER_FIELD_MAX_CHARS = 800;

// Strip ASCII control characters (except \t, \n, \r which whitespace collapse normalizes).
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

export function sanitizeLedgerText(
  raw: string | undefined,
  maxChars = LEDGER_FIELD_MAX_CHARS,
  fallback = '',
): string {
  if (!raw) return fallback;
  const cleaned = raw.replace(CONTROL_CHAR_PATTERN, ' ').trim();
  if (!cleaned) return fallback;
  if (containsSensitiveToken(cleaned)) {
    return fallback;
  }
  return sanitizeRichCardText(cleaned, maxChars, fallback);
}

export function buildInboxItemBasis(item: CaptainInboxItem): string {
  const candidate = item.question?.trim() || stripPoliteClosingQuestions(item.summary);
  return sanitizeLedgerText(
    candidate,
    LEDGER_FIELD_MAX_CHARS,
    sanitizeProjectionText(item.matterTitle, 120, '待处理事项'),
  );
}

export interface WriteDisposalLedgerInput {
  id?: string;
  captainId: string;
  ownerId: string;
  matterId?: string;
  matterTitle?: string;
  sessionId?: string;
  title: string;
  summary?: string;
  kind?: CaptainDigestEntryKind;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  action: CaptainDigestAction;
  basis?: string;
  outcome: string;
  needsLook?: boolean;
}

/**
 * Persists an explicit human or Captain disposal ledger entry.
 * Intentionally omits `sourceTurnId` so multiple real disposals on the same
 * session are NEVER silently swallowed by `idx_captain_digest_turn_dedupe`.
 */
export async function writeDisposalLedgerEntry(
  store: CaptainStore,
  input: WriteDisposalLedgerInput,
): Promise<{ entry: CaptainDigestEntry; created: boolean }> {
  const id = input.id ?? randomUUID();
  const safeTitle = sanitizeProjectionText(input.title, 80, input.matterTitle || '处置记录');
  const safeOutcome = sanitizeLedgerText(input.outcome, LEDGER_FIELD_MAX_CHARS, safeTitle);
  const safeBasis = input.basis ? sanitizeLedgerText(input.basis, LEDGER_FIELD_MAX_CHARS, '') : '';
  const safeSummary = sanitizeLedgerText(
    input.summary ?? safeOutcome,
    LEDGER_FIELD_MAX_CHARS,
    safeOutcome,
  );
  return store.createDigestEntry({
    id,
    captainId: input.captainId,
    ownerId: input.ownerId,
    ...(input.matterId && { matterId: input.matterId }),
    ...(input.matterTitle && {
      matterTitle: sanitizeProjectionText(input.matterTitle, 120, input.matterId ?? safeTitle),
    }),
    ...(input.sessionId && { sessionId: input.sessionId }),
    title: safeTitle,
    summary: safeSummary,
    kind: input.kind ?? 'progress',
    actor: input.actor,
    action: input.action,
    ...(safeBasis && { basis: safeBasis }),
    outcome: safeOutcome,
    needsLook: input.needsLook ?? false,
  });
}

export async function recordUserDecisionLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  option?: CaptainDecisionOption;
  replyText?: string;
  receiptNote?: string;
  delegated?: boolean;
}): Promise<void> {
  const { store, ownerId, item, option, replyText, receiptNote, delegated } = params;
  const safeReply = sanitizeLedgerText(replyText, 500, '');
  let outcome: string;
  if (delegated) {
    outcome = safeReply ? `已交给船长核查甄别：${safeReply}` : '已交给船长核查甄别。';
  } else if (option && safeReply) {
    outcome = `选择「${sanitizeProjectionText(option.label, 120, option.id)}」并回复：${safeReply}`;
  } else if (option) {
    const label = sanitizeProjectionText(option.label, 120, option.id);
    const effect = option.effect ? sanitizeLedgerText(option.effect, 240, '') : '';
    outcome = effect ? `选择「${label}」（${effect}）` : `选择「${label}」并发送执行。`;
  } else if (safeReply) {
    outcome = `直接回复：${safeReply}`;
  } else {
    outcome = receiptNote || `已拍板处理「${item.matterTitle}」。`;
  }

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '事项拍板',
    actor: 'user',
    action: delegated ? 'handed_off' : 'decided',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxDismissLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  optionLabel?: string;
  reason?: string;
}): Promise<void> {
  const { store, ownerId, item, actor, optionLabel, reason } = params;
  const safeReason = sanitizeLedgerText(reason, 500, '');
  const safeOpt = optionLabel ? sanitizeProjectionText(optionLabel, 120, '') : '';
  const outcome = safeOpt
    ? `已选择「${safeOpt}」并静默关闭。`
    : safeReason
      ? `已关闭：${safeReason}`
      : actor === 'captain'
        ? '已核查确认无需用户介入，静默关闭。'
        : '已阅关闭，无需继续跟进。';

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '关闭待处理',
    kind: 'filtered',
    actor,
    action: 'dismissed',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxSnoozeLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  snoozeUntil: string;
  reason?: string;
}): Promise<void> {
  const { store, ownerId, item, actor, snoozeUntil, reason } = params;
  const safeReason = sanitizeLedgerText(reason, 400, '');
  const outcome = safeReason
    ? `已暂缓至 ${snoozeUntil}（${safeReason}）。`
    : `已暂缓至 ${snoozeUntil}。`;

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '暂缓待处理',
    kind: 'filtered',
    actor,
    action: 'snoozed',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxArchiveLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  filtered: boolean;
  reason?: string;
  policyNote?: string;
}): Promise<void> {
  const { store, ownerId, item, actor, filtered, reason, policyNote } = params;
  const safeReason = sanitizeLedgerText(reason, 400, '');
  const safePolicy = sanitizeLedgerText(policyNote, 240, '');
  const parts: string[] = [filtered ? '已归入进展并沉淀分诊策略' : '已归入今日进展'];
  if (safeReason) parts.push(`理由：${safeReason}`);
  if (safePolicy) parts.push(`策略：${safePolicy}`);

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '归档进展',
    kind: filtered ? 'filtered' : 'progress',
    actor,
    action: 'archived',
    basis: buildInboxItemBasis(item),
    outcome: parts.join('；'),
  });
}

export async function recordInboxCaptainReplyLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  authorizationBasis: string;
  replyText: string;
}): Promise<void> {
  const { store, ownerId, item, authorizationBasis, replyText } = params;
  const safeAuth = sanitizeLedgerText(authorizationBasis, 240, '已获授权');
  const safeReply = sanitizeLedgerText(replyText, 480, '');
  const outcome = safeReply
    ? `按授权（${safeAuth}）回复原主控：${safeReply}`
    : `按授权（${safeAuth}）已回复原主控。`;

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '授权回复',
    actor: 'captain',
    action: 'decided',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxHandoffLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  targetMatterTitle: string;
  targetSessionId: string;
  note?: string;
}): Promise<void> {
  const { store, ownerId, item, actor, targetMatterTitle, targetSessionId, note } = params;
  const safeTarget = sanitizeProjectionText(targetMatterTitle, 120, '目标事项');
  const safeNote = sanitizeLedgerText(note, 400, '');
  const outcome = safeNote
    ? `已转交至「${safeTarget}」主控继续跟进：${safeNote}`
    : `已转交至「${safeTarget}」主控继续跟进。`;

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: targetSessionId || item.sessionId,
    title: item.matterTitle || safeTarget,
    actor,
    action: 'handed_off',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxReopenLedger(params: {
  store: CaptainStore;
  ownerId: string;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  note?: string;
  question?: string;
}): Promise<void> {
  const { store, ownerId, item, actor, note, question } = params;
  const safeNote = sanitizeLedgerText(note, 400, '');
  const safeQ = sanitizeLedgerText(question, 300, '');
  const detail = safeNote || safeQ;
  const outcome = detail ? `已退回「待我处理」：${detail}` : '已退回「待我处理」等待拍板。';

  await writeDisposalLedgerEntry(store, {
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    title: item.matterTitle || '退回待处理',
    actor,
    action: 'raised',
    basis: buildInboxItemBasis(item),
    outcome,
  });
}

export async function recordInboxRaiseLedger(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  item: CaptainInboxItem;
  actor: Extract<CaptainDigestActor, 'user' | 'captain'>;
  whyNeedsUser?: string;
  updated: boolean;
}): Promise<void> {
  const { store, captain, item, actor, whyNeedsUser, updated } = params;
  const safeQuestion = sanitizeLedgerText(item.question ?? item.summary, 500, '待处理事项');
  const basis = sanitizeLedgerText(
    whyNeedsUser || (item.matterTitle ? `关联事项：${item.matterTitle}` : ''),
    LEDGER_FIELD_MAX_CHARS,
    '船长主动提级提醒',
  );
  const outcome = `${updated ? '更新待处理卡片' : '提级待处理卡片'}：${safeQuestion}`;

  await writeDisposalLedgerEntry(store, {
    captainId: captain.id,
    ownerId: captain.ownerId,
    matterId: item.matterId || undefined,
    matterTitle: item.matterTitle || captain.name,
    sessionId: item.sessionId,
    title: item.matterTitle || captain.name,
    actor,
    action: 'raised',
    basis,
    outcome,
  });
}

export async function recordRouteDispatchedLedger(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  action: 'existing' | 'created';
  matterId: string;
  matterTitle: string;
  sessionId?: string;
  intent: string;
  worktreeManaged?: boolean;
}): Promise<void> {
  const { store, captain, action, matterId, matterTitle, sessionId, intent, worktreeManaged } =
    params;
  const safeTitle = sanitizeProjectionText(matterTitle, 120, matterId);
  const safeIntent = sanitizeLedgerText(intent, 500, '派发事项执行');
  const outcome =
    action === 'created'
      ? `已新建事项「${safeTitle}」并派发启动${worktreeManaged ? '（独立 worktree）' : ''}：${safeIntent}`
      : `已派发至事项「${safeTitle}」主控执行：${safeIntent}`;

  await writeDisposalLedgerEntry(store, {
    captainId: captain.id,
    ownerId: captain.ownerId,
    matterId,
    matterTitle: safeTitle,
    sessionId: sessionId || undefined,
    title: safeTitle,
    actor: 'captain',
    action: 'dispatched',
    basis: safeIntent,
    outcome,
  });
}

export async function recordRouteReceiptLedger(
  store: CaptainStore,
  captain: CaptainInstance,
  receipt: {
    action: 'existing' | 'created';
    targetMatterId: string;
    targetSessionId?: string;
    label: string;
    worktreeManaged?: boolean;
  },
  intent: string,
): Promise<void> {
  await recordRouteDispatchedLedger({
    store,
    captain,
    action: receipt.action,
    matterId: receipt.targetMatterId,
    matterTitle: receipt.label,
    sessionId: receipt.targetSessionId,
    intent,
    worktreeManaged: receipt.worktreeManaged,
  });
}

export async function recordOpsLedger(params: {
  store: CaptainStore;
  captain: CaptainInstance;
  id?: string;
  matterId?: string;
  matterTitle?: string;
  sessionId?: string;
  title: string;
  basis?: string;
  outcome: string;
  kind?: CaptainDigestEntryKind;
}): Promise<string> {
  const id = params.id ?? randomUUID();
  await writeDisposalLedgerEntry(params.store, {
    id,
    captainId: params.captain.id,
    ownerId: params.captain.ownerId,
    matterId: params.matterId,
    matterTitle: params.matterTitle,
    sessionId: params.sessionId,
    title: params.title,
    summary: params.outcome,
    kind: params.kind ?? 'filtered',
    actor: 'captain',
    action: 'ops',
    basis: params.basis,
    outcome: params.outcome,
  });
  return id;
}

export async function recordAutoDigestLedger(params: {
  store: CaptainStore;
  captainId: string;
  ownerId: string;
  matterId?: string;
  matterTitle?: string;
  sessionId?: string;
  sourceTurnId?: string;
  title: string;
  summary: string;
  kind: CaptainDigestEntryKind;
  basis?: string;
  needsLook?: boolean;
}): Promise<{ entry: CaptainDigestEntry; created: boolean }> {
  const action: CaptainDigestAction = params.kind === 'completed' ? 'completed' : 'progress';
  const safeBasis = params.basis
    ? sanitizeLedgerText(params.basis, LEDGER_FIELD_MAX_CHARS, '')
    : '';
  const safeOutcome = sanitizeLedgerText(params.summary, LEDGER_FIELD_MAX_CHARS, params.summary);
  return params.store.createDigestEntry({
    id: randomUUID(),
    captainId: params.captainId,
    ownerId: params.ownerId,
    ...(params.matterId && { matterId: params.matterId }),
    ...(params.matterTitle && { matterTitle: params.matterTitle }),
    ...(params.sessionId && { sessionId: params.sessionId }),
    ...(params.sourceTurnId && { sourceTurnId: params.sourceTurnId }),
    title: params.title,
    summary: params.summary,
    kind: params.kind,
    actor: 'auto',
    action,
    ...(safeBasis && { basis: safeBasis }),
    outcome: safeOutcome,
    needsLook: params.needsLook ?? false,
  });
}
