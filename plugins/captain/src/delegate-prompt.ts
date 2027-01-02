import { randomUUID } from 'node:crypto';
import { inferTurnCategory, stripPoliteClosingQuestions } from './inbox-rules.ts';
import type {
  CaptainDecisionCard,
  CaptainDecisionOption,
  CaptainDecisionSeverity,
  CaptainDecisionSourceKind,
  CaptainInboxItem,
  CaptainInboxState,
} from './model.ts';
import { containsSensitiveToken, sanitizeProjectionText } from './redaction.ts';
import type { CreateDigestEntryInput, CreateTriagePolicyInput } from './store/contract.ts';
import { inboxItemToDecisionCard } from './triage-pipeline.ts';

export interface DelegateToCaptainPromptInput {
  item: CaptainInboxItem;
  card: CaptainDecisionCard;
  /** Optimistic-lock version the Captain will observe after transition to `delegated`. */
  delegatedVersion: number;
  /** Optional supplementary note supplied by the user when delegating. */
  userNote?: string;
}

const MAX_QUESTION_CHARS = 600;
const MAX_EXCERPT_CHARS = 600;
const MAX_USER_NOTE_CHARS = 400;

function sanitizeMultilineExcerpt(raw: string | undefined, maxChars: number): string[] {
  if (!raw?.trim()) return [];
  const out: string[] = [];
  let used = 0;
  for (const rawLine of raw.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    const safe = containsSensitiveToken(trimmed)
      ? '[敏感内容已脱敏]'
      : sanitizeProjectionText(trimmed, 240, '');
    if (!safe) continue;
    const remaining = maxChars - used;
    if (remaining <= 0) break;
    const clipped =
      safe.length > remaining ? `${safe.slice(0, Math.max(1, remaining - 1))}…` : safe;
    if (!out.includes(clipped)) {
      out.push(clipped);
      used += clipped.length + 1;
    }
    if (out.length >= 8) break;
  }
  return out;
}

/**
 * Builds a structured, redacted, two-branch triage delegation prompt for the Captain.
 *
 * Security & anti-echo invariants:
 * - Never instructs the Captain to blindly reply a final decision to the origin Matter lead.
 * - Includes full item metadata (`itemId`, `version`, `matterId`, `sourceSessionId`,
 *   `sourceTurnId`, `sourceKind`, `triageReason`), full sanitized question, options, and excerpts.
 * - Enforces a mandatory read-first, two-branch SOP:
 *   - Branch A (false positive / receipt / resolved / covered by parent): silently close via
 *     `captain_inbox_resolve` (`dismiss` or `archive_progress`) with ZERO messages to origin lead.
 *   - Branch B (genuine pending decision): analyze trade-offs and ask the user; never overstep
 *     to send final decisions to the origin lead without explicit user authorization.
 */
export function buildDelegateToCaptainPrompt(input: DelegateToCaptainPromptInput): string {
  const { item, card, delegatedVersion, userNote } = input;
  const matterTitle = sanitizeProjectionText(item.matterTitle, 120, item.matterId);
  const sessionTitle = item.sessionTitle ? sanitizeProjectionText(item.sessionTitle, 120, '') : '';
  const question = sanitizeProjectionText(
    item.question ?? card.question ?? item.summary,
    MAX_QUESTION_CHARS,
    sanitizeProjectionText(card.question, MAX_QUESTION_CHARS, '待核查事项'),
  );
  const whyNeedsUser = sanitizeProjectionText(
    item.whyNeedsUser ?? card.whyNeedsUser,
    240,
    '需要核查是否确需用户拍板。',
  );
  const triageReason = sanitizeProjectionText(item.triageReason, 120, 'unspecified');

  const optionLines = card.options.map((opt, idx) => {
    const label = sanitizeProjectionText(opt.label, 120, `选项 ${idx + 1}`);
    const effect = opt.effect ? sanitizeProjectionText(opt.effect, 160, '') : '';
    const rec = opt.recommended ? '[推荐] ' : '';
    return `  ${idx + 1}. ${rec}${label}（id=${opt.id}）${effect ? ` — ${effect}` : ''}`;
  });

  const excerptLines: string[] = [];
  for (const ev of card.evidence) {
    const safe = sanitizeProjectionText(ev, 220, '');
    if (safe && !excerptLines.includes(safe)) excerptLines.push(safe);
  }
  for (const line of sanitizeMultilineExcerpt(item.summary, MAX_EXCERPT_CHARS)) {
    if (!excerptLines.includes(line) && excerptLines.length < 8) {
      excerptLines.push(line);
    }
  }

  const safeUserNote = userNote?.trim()
    ? sanitizeProjectionText(userNote, MAX_USER_NOTE_CHARS, '[敏感内容已脱敏]')
    : '';

  const sections: string[] = [
    '[船长收件箱甄别委托]',
    '用户将以下待处理条目交给你先核查甄别，请严格遵循「先查后处、不越权代拍板」两分支 SOP：',
    '',
    '【条目元数据】',
    `- itemId: ${item.id}`,
    `- version: ${delegatedVersion}`,
    `- matterId: ${item.matterId}`,
    `- matterTitle: ${matterTitle}`,
    `- sourceSessionId: ${item.sessionId}`,
    ...(sessionTitle ? [`- sourceSessionTitle: ${sessionTitle}`] : []),
    `- sourceTurnId: ${item.sourceTurnId}`,
    `- sourceKind: ${card.sourceKind}（severity: ${card.severity}）`,
    `- triageReason: ${triageReason}`,
    '',
    '【待甄别内容与上下文】',
    `- 完整问题：${question}`,
    `- 提级说明：${whyNeedsUser}`,
    ...(optionLines.length > 0 ? ['- 候选选项：', ...optionLines] : []),
    ...(excerptLines.length > 0
      ? ['- 原文/上下文摘录：', ...excerptLines.map((line) => `  - ${line}`)]
      : []),
    ...(safeUserNote ? [`- 用户补充说明：${safeUserNote}`] : []),
    '',
    '【先查后处两分支 SOP（必须严格遵守）】',
    `1. 先只读核查：先用 \`session_read\` 核查原会话（${item.sessionId}）最新上下文，必要时用 \`captain_inbox_list\` 核对条目当前状态与版本。`,
    '2. 分支 A（甄别为误报 / 已落实 / 已解决 / 确认回执 / 纯播报 / 已被父事项覆盖）：',
    `   - 立即调用 \`captain_inbox_resolve\`（\`itemId: "${item.id}"\`, \`expectedVersion: ${delegatedVersion}\`, \`action: "dismiss"\` 或 \`"archive_progress"\`，按需传 \`reason\` / \`learnScope\`）静默关闭本项；`,
    `   - 严禁向原主控（${item.sessionId}）发送任何消息（避免确认回声死循环）；`,
    '   - 在本对话中简明告知用户核查结论与已静默关闭原因。',
    '3. 分支 B（确属真实未决拍板或高风险取舍）：',
    '   - 绝不越权代替用户向原主控发送最终指令；',
    `   - 基于查证后的原会话上下文，在本对话中输出精炼利弊分析与推荐选项请用户拍板（如需退回「待我处理」卡槽，可调用 \`captain_inbox_resolve\` \`action: "reopen"\` 附核查备注）；`,
    '   - 仅在用户明确授权（或补充说明已明确授权且处于低风险策略白名单边界内）时，方可调用 `captain_inbox_resolve`（`action: "reply"`, `replyText`, `authorizationBasis`）向原主控回复并同步结果给用户。',
  ];

  return sections.join('\n');
}

export function formatDecisionOptionReply(params: {
  matterTitle: string;
  selectedOption?: CaptainDecisionOption;
  customReply: string;
}): { outboundText: string; receiptNote: string } {
  const { matterTitle, selectedOption, customReply } = params;
  if (selectedOption && customReply) {
    return {
      outboundText: `${selectedOption.label}\n\n${customReply}`,
      receiptNote: `已选择「${selectedOption.label}」并附言回复「${matterTitle}」`,
    };
  }
  if (selectedOption) {
    return {
      outboundText: selectedOption.effect
        ? `${selectedOption.label}（${selectedOption.effect}）`
        : selectedOption.label,
      receiptNote: `已选择「${selectedOption.label}」并回复「${matterTitle}」`,
    };
  }
  return {
    outboundText: customReply,
    receiptNote: `已直接回复「${matterTitle}」`,
  };
}

export interface CaptainMcpInboxItemView {
  itemId: string;
  version: number;
  state: CaptainInboxState;
  matterId: string;
  matterTitle: string;
  sessionId: string;
  sessionTitle?: string;
  sourceTurnId: string;
  sourceMessageId?: string;
  dedupeKey?: string;
  sourceKind: CaptainDecisionSourceKind;
  severity: CaptainDecisionSeverity;
  triageReason?: string;
  closeReason?: string;
  question: string;
  whyNeedsUser: string;
  options: CaptainDecisionOption[];
  summary: string;
  context: string[];
  snoozeUntil?: string;
  replyRequestId?: string;
  createdAt: string;
  updatedAt: string;
}

export function toMcpInboxItemView(item: CaptainInboxItem): CaptainMcpInboxItemView {
  const card = inboxItemToDecisionCard(item);
  const question = sanitizeProjectionText(
    item.question ?? card.question ?? item.summary,
    MAX_QUESTION_CHARS,
    card.question,
  );
  const summary = sanitizeProjectionText(item.summary, MAX_EXCERPT_CHARS, card.question);
  const sessionTitle = item.sessionTitle
    ? sanitizeProjectionText(item.sessionTitle, 120, '')
    : undefined;
  return {
    itemId: item.id,
    version: item.version,
    state: item.state,
    matterId: item.matterId,
    matterTitle: sanitizeProjectionText(item.matterTitle, 120, item.matterId),
    sessionId: item.sessionId,
    ...(sessionTitle && { sessionTitle }),
    sourceTurnId: item.sourceTurnId,
    ...(item.sourceMessageId && { sourceMessageId: item.sourceMessageId }),
    ...(item.dedupeKey && { dedupeKey: item.dedupeKey }),
    sourceKind: card.sourceKind,
    severity: card.severity,
    ...(item.triageReason && { triageReason: item.triageReason }),
    ...(item.closeReason && { closeReason: item.closeReason }),
    question,
    whyNeedsUser: card.whyNeedsUser,
    options: card.options,
    summary,
    context: card.evidence,
    ...(item.snoozeUntil && { snoozeUntil: item.snoozeUntil }),
    ...(item.replyRequestId && { replyRequestId: item.replyRequestId }),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

export function buildArchivePolicyInput(params: {
  ownerId: string;
  item: CaptainInboxItem;
  learnScope: 'matter' | 'category';
  note?: string;
}): CreateTriagePolicyInput {
  const { ownerId, item, learnScope, note } = params;
  const category = inferTurnCategory(item.question ?? item.summary);
  const patternValue = learnScope === 'matter' ? item.matterId : category;
  const resolvedNote =
    note?.trim() ||
    (learnScope === 'category'
      ? `全局归档同类（${category}）汇报至今日航志`
      : `将「${item.matterTitle}」同类常规汇报归入今日航志`);
  return {
    id: randomUUID(),
    ownerSubject: ownerId,
    captainId: item.captainId,
    ...(learnScope === 'matter' && { matterId: item.matterId }),
    patternKind: learnScope,
    patternValue,
    action: 'digest',
    note: resolvedNote,
  };
}

export function buildArchiveDigestEntryInput(params: {
  ownerId: string;
  item: CaptainInboxItem;
  filtered: boolean;
}): CreateDigestEntryInput {
  const { ownerId, item, filtered } = params;
  return {
    id: randomUUID(),
    captainId: item.captainId,
    ownerId,
    matterId: item.matterId,
    matterTitle: item.matterTitle,
    sessionId: item.sessionId,
    sourceTurnId: item.sourceTurnId,
    title: sanitizeProjectionText(item.matterTitle, 80, '事项进展'),
    summary: sanitizeProjectionText(
      stripPoliteClosingQuestions(item.question ?? item.summary),
      280,
      `${item.matterTitle} 已归入今日航志。`,
    ),
    kind: filtered ? 'filtered' : 'progress',
    needsLook: false,
  };
}
