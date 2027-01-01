import { PierError, type Activity, type Session, type SessionTurnFailure } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  formatCompactReceiptFields,
  receiptNeedsDeepRead,
  type DeliveryReceipt,
} from './delivery-receipt.ts';
import { formatDoneWhenCallbackField, type DoneWhenItem } from './done-when.ts';
import {
  classifyFailureDisposal,
  formatCallbackFailureFields,
  formatDelegationFailureSummary,
  isGenericFailureDigest,
} from './failure-format.ts';
import { formatStallDuration } from './stall-watchdog-model.ts';
import type { DelegationStatus } from './model.ts';

export const callbackEnvelopeLimits = {
  /** Hard total character budget for coalesced callbacks sent to MCP-capable supervisors. */
  mcpMaxTotalChars: 4_000,
  /** Default digest ceiling when receipt is present (MCP or non-MCP). */
  receiptDigestChars: 160,
  /** Default digest ceiling when receipt is absent (safe for 260-unit surrogate boundary). */
  plainDigestChars: 260,
  /** Hard ceiling for any single digest value in MCP callbacks. */
  mcpHardDigestChars: 1_000,
  /** Hard per-item inline finalReply ceiling when supervisor explicitly lacks Pier MCP. */
  noMcpMaxReplyChars: 3_000,
  /** Hard total character budget when supervisor explicitly lacks Pier MCP. */
  noMcpMaxTotalChars: 8_000,
  /** Hard length ceiling for the single-line trailing status/guidance hint. */
  maxFooterLineChars: 100,
} as const;

export interface MatterCallbackEventItem {
  delegationId: string;
  childSessionId: string;
  childTitle: string;
  matterId: string;
  matterTitle: string;
  goal: string;
  status: DelegationStatus;
  autoRounds: number;
  maxAutoRounds: number;
  finalReply?: string;
  digest: string;
  receipt?: DeliveryReceipt;
  lastChildActivity?: Activity['state'];
  lastFailure?: SessionTurnFailure;
  escalationReason?: string;
  escalationOptions?: readonly string[];
  doneWhen?: readonly DoneWhenItem[];
  eventType?: 'no_progress';
  stalledMs?: number;
  stallAlertCount?: number;
  stallEscalationAlerts?: number;
}

export interface FormatMatterCallbackOptions {
  requestId?: string;
  /**
   * Whether the receiving supervisor session has Pier MCP access.
   * Defaults to `true` (pull-first compact policy) when omitted or unknown;
   * only set to `false` when the target runtime explicitly lacks Pier MCP (e.g. `agy-app`).
   */
  supervisorHasMcp?: boolean;
}

const CALLBACK_OPEN_PREFIX = '<pier-matter-events';
const CALLBACK_OPEN = '<pier-matter-events>';
const CALLBACK_CLOSE = '</pier-matter-events>';
const CALLBACK_REGEX =
  /^<pier-matter-events(?:\s+requestId="([^"\r\n<>]+)")?>\r?\n([\s\S]*?)\r?\n<\/pier-matter-events>/;
const REDIRECT_NOTICE_PREFIX = /^\[自动转投：[^\r\n]+\]\r?\n+/;

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(1, maxChars - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function clipFooterLine(line: string, maxChars: number): string {
  const oneLine = line
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (oneLine.length <= maxChars) return oneLine;
  return oneLine.slice(0, Math.max(1, maxChars - 2)).replace(/[\uD800-\uDBFF]$/, '') + '…。';
}

function countPendingDoneWhenItems(items: readonly MatterCallbackEventItem[]): number {
  let count = 0;
  for (const item of items) {
    if (!item.doneWhen?.length) continue;
    for (const entry of item.doneWhen) {
      if (entry.status === 'pending' || entry.status === 'failed') count += 1;
    }
  }
  return count;
}

function formatItemLine(item: MatterCallbackEventItem, compact: boolean): string {
  const effectiveDigest =
    item.lastFailure && isGenericFailureDigest(item.digest)
      ? formatDelegationFailureSummary(item.lastFailure)
      : item.digest;

  if (compact) {
    const parts = [
      `- sessionId=${item.childSessionId}`,
      `delegationId=${item.delegationId}`,
      `status=${item.status}`,
    ];
    if (item.receipt) {
      parts.push(...formatCompactReceiptFields(item.receipt).slice(0, 4));
    }
    if (item.lastFailure) {
      parts.push(...formatCallbackFailureFields(item.lastFailure).slice(0, 3));
    }
    if (effectiveDigest?.trim()) {
      parts.push(`digest=${JSON.stringify(cleanInline(effectiveDigest, 100))}`);
    }
    return parts.join(' | ');
  }

  const parts = [
    `- child=${cleanInline(item.childTitle, 80)}`,
    `sessionId=${item.childSessionId}`,
    `delegationId=${item.delegationId}`,
    `matter=${cleanInline(item.matterTitle, 60)}`,
    `status=${item.status}`,
    ...(item.eventType === 'no_progress'
      ? [
          'event=no_progress',
          ...(item.stalledMs !== undefined
            ? [`stalledFor=${formatStallDuration(item.stalledMs, true)}`]
            : []),
          ...(item.stallAlertCount !== undefined
            ? [
                `stallAlert=${item.stallAlertCount}${item.stallEscalationAlerts ? `/${item.stallEscalationAlerts}` : ''}`,
              ]
            : []),
          ...(item.lastChildActivity ? [`lastActivity=${item.lastChildActivity}`] : []),
        ]
      : []),
    `rounds=${item.autoRounds}/${item.maxAutoRounds}`,
    `goal=${JSON.stringify(cleanInline(item.goal, 140))}`,
  ];
  const doneWhenField = formatDoneWhenCallbackField(item.doneWhen);
  if (doneWhenField) parts.push(doneWhenField);
  if (item.receipt) {
    parts.push(...formatCompactReceiptFields(item.receipt));
    if (effectiveDigest?.trim()) {
      parts.push(
        `digest=${JSON.stringify(cleanInline(effectiveDigest, callbackEnvelopeLimits.receiptDigestChars))}`,
      );
    }
  } else {
    parts.push(
      `digest=${JSON.stringify(cleanInline(effectiveDigest, callbackEnvelopeLimits.plainDigestChars))}`,
    );
  }
  if (item.lastFailure) {
    parts.push(...formatCallbackFailureFields(item.lastFailure));
  }
  if (item.escalationReason) {
    parts.push(`escalation=${JSON.stringify(cleanInline(item.escalationReason, 160))}`);
  }
  if (item.escalationOptions?.length) {
    parts.push(`options=${JSON.stringify(item.escalationOptions.slice(0, 6))}`);
  }
  return parts.join(' | ');
}

function formatCompactFooter(
  items: readonly MatterCallbackEventItem[],
  supervisorHasMcp: boolean,
): string {
  const pendingDoneWhenCount = countPendingDoneWhenItems(items);
  const hasWaitingApproval = items.some((item) => item.status === 'waiting-approval');
  const hasEscalation = items.some(
    (item) => item.status === 'needs-human' || Boolean(item.escalationReason),
  );
  const hasFailure = items.some(
    (item) => Boolean(item.lastFailure) || item.lastChildActivity === 'failed',
  );
  const hasInterrupted = items.some((item) => item.lastChildActivity === 'interrupted');
  const hasNoProgress = items.some((item) => item.eventType === 'no_progress');
  const hasUnverifiedDoneWhen = pendingDoneWhenCount > 0;
  const allCleanReceipts =
    !hasWaitingApproval &&
    !hasEscalation &&
    !hasFailure &&
    !hasInterrupted &&
    !hasNoProgress &&
    !hasUnverifiedDoneWhen &&
    items.length > 0 &&
    items.every((item) => Boolean(item.receipt) && !receiptNeedsDeepRead(item.receipt));

  if (allCleanReceipts) {
    return clipFooterLine(
      supervisorHasMcp
        ? '状态：回执齐全可直接决策；收口用 matter_delegate，详查按需 session_read。'
        : '状态：回执齐全可直接决策；收口用 pier matter delegation，详查按需 pier read。',
      callbackEnvelopeLimits.maxFooterLineChars,
    );
  }

  let hasChannelSwitch = false;
  let hasRateLimited = false;
  let hasContextOverflow = false;
  let hasInspectFailure = false;
  for (const item of items) {
    if (!item.lastFailure && item.lastChildActivity !== 'failed') continue;
    const disposal = classifyFailureDisposal(item.lastFailure);
    if (disposal === 'switch_channel') hasChannelSwitch = true;
    else if (disposal === 'rate_limited') hasRateLimited = true;
    else if (disposal === 'context_overflow') hasContextOverflow = true;
    else hasInspectFailure = true;
  }

  const tags: string[] = [];
  if (hasUnverifiedDoneWhen) tags.push(`待核销 doneWhen：${pendingDoneWhenCount} 项`);
  if (hasWaitingApproval) tags.push('waiting-approval 禁代批');
  if (hasEscalation) tags.push('含待拍板/升级项');
  if (hasNoProgress) tags.push('no_progress 告警');
  if (hasChannelSwitch) {
    tags.push(
      supervisorHasMcp
        ? '通道/额度失败勿续发 session_send，请健康通道 matter_dispatch（contextRefs.sessionIds）'
        : '通道/额度失败请改用健康通道新派并接力原进展',
    );
  }
  if (hasRateLimited) tags.push('限流勿重撞');
  if (hasContextOverflow) tags.push('上下文超限请新派接力');
  if (hasInspectFailure) {
    tags.push(supervisorHasMcp ? '失败请先 session_read 核实' : '失败请先 pier read 核实');
  }
  if (hasInterrupted) tags.push('人工中断勿擅自重启');

  const actionTail = supervisorHasMcp
    ? '详查用 session_read，收口用 matter_delegate'
    : '详查用 pier read，收口用 pier matter delegation';

  if (tags.length === 0) {
    return clipFooterLine(`提示：${actionTail}。`, callbackEnvelopeLimits.maxFooterLineChars);
  }

  const hasPrefixColon = tags[0]!.includes('：') || tags[0]!.includes(':');
  const head = hasPrefixColon ? tags.join('；') : `提示：${tags.join('；')}`;
  const withAction = `${head}；${actionTail}。`;
  if (withAction.length <= callbackEnvelopeLimits.maxFooterLineChars) {
    return withAction;
  }
  const withoutAction = `${head}。`;
  if (withoutAction.length <= callbackEnvelopeLimits.maxFooterLineChars) {
    return withoutAction;
  }
  return clipFooterLine(withoutAction, callbackEnvelopeLimits.maxFooterLineChars);
}

function formatIndexLine(item: MatterCallbackEventItem): string {
  const parts = [
    `- sessionId=${item.childSessionId}`,
    `delegationId=${item.delegationId}`,
    `status=${item.status}`,
  ];
  if (item.lastFailure) {
    parts.push(`failureKind=${item.lastFailure.kind}`);
  }
  return parts.join(' | ');
}

function fitEnvelopeLines(
  items: readonly MatterCallbackEventItem[],
  openTag: string,
  maxBlockChars: number,
  supervisorHasMcp: boolean,
): string[] {
  const wrapperChars = openTag.length + CALLBACK_CLOSE.length + 2;
  const fullLines = items.map((item) => formatItemLine(item, false));
  const fullLen = wrapperChars + fullLines.reduce((acc, l) => acc + l.length + 1, 0);
  if (fullLen <= maxBlockChars) return fullLines;

  const compactLines = items.map((item) => formatItemLine(item, true));
  const compactLen = wrapperChars + compactLines.reduce((acc, l) => acc + l.length + 1, 0);
  if (compactLen <= maxBlockChars) return compactLines;

  const indexLines = items.map((item) => formatIndexLine(item));
  const indexLen = wrapperChars + indexLines.reduce((acc, l) => acc + l.length + 1, 0);
  if (indexLen <= maxBlockChars) return indexLines;

  const pullTool = supervisorHasMcp ? 'matter_delegations' : 'pier matter show';
  const reserveOverflowNote = 48 + pullTool.length;
  const kept: string[] = [];
  let used = wrapperChars;
  for (let i = 0; i < indexLines.length; i += 1) {
    const remainingAfter = indexLines.length - i - 1;
    const line = indexLines[i]!;
    const need = line.length + 1 + (remainingAfter > 0 ? reserveOverflowNote : 0);
    if (kept.length > 0 && used + need > maxBlockChars) {
      kept.push(`- …（其余 ${indexLines.length - i} 条已折叠，请用 ${pullTool} 查看）`);
      break;
    }
    if (kept.length === 0 && used + line.length + 1 > maxBlockChars) {
      const avail = Math.max(48, maxBlockChars - used - 2);
      kept.push(cleanInline(line, avail));
      if (remainingAfter > 0) {
        kept.push(`- …（其余 ${remainingAfter} 条已折叠，请用 ${pullTool} 查看）`);
      }
      break;
    }
    kept.push(line);
    used += line.length + 1;
  }
  return kept;
}

/**
 * Determine whether the target supervisor session should receive pull-first compact callbacks.
 * - Explicit `session.pierMcp` (`'read' | 'read-write'`) => `true`.
 * - Explicit `creationCapabilities(agent, deviceId).pierMcp === false` (e.g. `agy-app`) => `false`.
 * - Absent or unknown metadata => `true` (pull-first compact policy by default).
 */
export async function resolveSupervisorHasMcp(
  host: Pick<PierPluginServerHost, 'creationCapabilities' | 'log'>,
  supervisorSessionId: string,
  sessions?: ReadonlyMap<string, Session>,
): Promise<boolean> {
  const session = sessions?.get(supervisorSessionId);
  if (!session) return true;
  if (session.pierMcp) return true;
  if (typeof host.creationCapabilities !== 'function') return true;
  try {
    const caps = await host.creationCapabilities(session.agent, session.device?.id);
    return caps.pierMcp !== false;
  } catch (error) {
    host.log('debug', 'pier.matters.callback_mcp_capability_probe_failed', {
      supervisorSessionId,
      code: error instanceof PierError ? error.code : 'capability_probe_failed',
    });
    return true;
  }
}

/** Format coalesced child completion/escalation events for waking a supervisor session. */
export function formatMatterCallbackEnvelope(
  items: readonly MatterCallbackEventItem[],
  options?: FormatMatterCallbackOptions,
): string {
  const supervisorHasMcp = options?.supervisorHasMcp !== false;
  const maxTotalChars = supervisorHasMcp
    ? callbackEnvelopeLimits.mcpMaxTotalChars
    : callbackEnvelopeLimits.noMcpMaxTotalChars;

  const safeRequestId = options?.requestId?.replace(/["<>\r\n\t]/g, '').trim();
  const openTag = safeRequestId
    ? `<pier-matter-events requestId="${safeRequestId}">`
    : CALLBACK_OPEN;
  const footer = formatCompactFooter(items, supervisorHasMcp);

  const headerBudget = Math.max(256, maxTotalChars - footer.length - 2);
  const envelopeLines = fitEnvelopeLines(items, openTag, headerBudget, supervisorHasMcp);
  const header = [openTag, ...envelopeLines, CALLBACK_CLOSE, ''].join('\n');

  // Pull-first for MCP-capable supervisors: NEVER inline full child finalReply bodies.
  if (supervisorHasMcp) {
    return header + '\n' + footer;
  }

  // Non-MCP runtimes (e.g. agy-app) get bounded inline excerpts strictly capped at
  // <= 3,000 chars per reply and <= 8,000 chars total across the whole batch.
  const finals = items.filter((item): item is MatterCallbackEventItem & { finalReply: string } =>
    Boolean(item.finalReply?.trim()),
  );
  if (!finals.length) return header + '\n' + footer;

  const remainingBudget = maxTotalChars - header.length - footer.length - 1;
  if (remainingBudget <= 64) return header + '\n' + footer;

  const share = Math.floor(remainingBudget / finals.length);
  const replies = finals.map(({ delegationId, finalReply }) => {
    const label = `子会话终稿（${delegationId}）\n`;
    const suffix = '\n（终稿已截断）';
    const maxBody = Math.min(
      callbackEnvelopeLimits.noMcpMaxReplyChars,
      share - label.length - suffix.length - 2,
    );
    if (maxBody <= 0) return '';
    const trimmed = finalReply.trim();
    const text =
      trimmed.length > maxBody
        ? trimmed.slice(0, maxBody).replace(/[\uD800-\uDBFF]$/, '') + suffix
        : trimmed;
    return label + text + '\n\n';
  });
  return header + '\n' + replies.join('') + footer;
}

export function parseMatterCallbackEnvelope(rawText: string): {
  isCallback: boolean;
  requestId?: string;
  items: Array<{
    childTitle: string;
    childSessionId: string;
    delegationId: string;
    matterTitle: string;
    status: string;
    rounds?: string;
  }>;
  body: string;
} {
  if (!rawText || !rawText.startsWith(CALLBACK_OPEN_PREFIX)) {
    return { isCallback: false, items: [], body: rawText };
  }
  const match = CALLBACK_REGEX.exec(rawText);
  if (!match) return { isCallback: false, items: [], body: rawText };
  const requestId = match[1]?.trim() || undefined;
  const items: Array<{
    childTitle: string;
    childSessionId: string;
    delegationId: string;
    matterTitle: string;
    status: string;
    rounds?: string;
  }> = [];
  for (const rawLine of match[2]!.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('- ')) continue;
    let childTitle = '';
    let childSessionId = '';
    let delegationId = '';
    let matterTitle = '';
    let status = '';
    let rounds: string | undefined;
    for (const seg of line.slice(2).split(' | ')) {
      if (seg.startsWith('child=')) childTitle = seg.slice(6);
      else if (seg.startsWith('sessionId=')) childSessionId = seg.slice(10);
      else if (seg.startsWith('delegationId=')) delegationId = seg.slice(13);
      else if (seg.startsWith('matter=')) matterTitle = seg.slice(7);
      else if (seg.startsWith('status=')) status = seg.slice(7);
      else if (seg.startsWith('rounds=')) rounds = seg.slice(7);
    }
    if (childSessionId) {
      items.push({ childTitle, childSessionId, delegationId, matterTitle, status, rounds });
    }
  }
  return {
    isCallback: items.length > 0,
    ...(requestId && { requestId }),
    items,
    body: rawText.slice(match[0].length).trim(),
  };
}

/**
 * Extract the deterministic `requestId` embedded in a leading `<pier-matter-events requestId="...">`
 * envelope (also tolerating an optional leading automatic-redirect notice line).
 */
export function extractCallbackEnvelopeRequestId(rawText: string): string | undefined {
  if (!rawText) return undefined;
  const normalized = rawText.replace(REDIRECT_NOTICE_PREFIX, '');
  if (!normalized.startsWith(CALLBACK_OPEN_PREFIX)) return undefined;
  const match = CALLBACK_REGEX.exec(normalized);
  return match?.[1]?.trim() || undefined;
}
