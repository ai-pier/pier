import {
  sanitizeFailureDetail,
  type Activity,
  type Detail,
  type Session,
  type SessionTurnFailure,
} from '@ai-pier/core';

const GENERIC_FAILURE_DIGESTS = new Set([
  '',
  '[执行失败]',
  '本轮执行失败',
  '[执行失败] 本轮执行失败',
  'turn failed',
  '[执行失败] turn failed',
  'execution failed',
  '[执行失败] execution failed',
  'failed',
  '[执行失败] failed',
  '（暂无法拉取子会话最新摘要，请查看会话详情）',
]);

function cleanInlineFailureText(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function isGenericFailureDigest(digest: string | undefined): boolean {
  if (!digest) return true;
  return GENERIC_FAILURE_DIGESTS.has(digest.trim().toLowerCase());
}

export function formatDelegationFailureSummary(failure: SessionTurnFailure): string {
  const detail = cleanInlineFailureText(sanitizeFailureDetail(failure.detail), 260);
  const parts = [`failureKind=${failure.kind}`];
  if (failure.code?.trim()) {
    parts.push(`code=${cleanInlineFailureText(failure.code, 64)}`);
  }
  if (failure.resetsAt?.trim()) {
    parts.push(`resetsAt=${cleanInlineFailureText(failure.resetsAt, 64)}`);
  }
  if (detail) {
    parts.push(`detail=${detail}`);
  }
  return `[执行失败] ${parts.join(' | ')}`;
}

export function formatCallbackFailureFields(failure: SessionTurnFailure): string[] {
  const detail = cleanInlineFailureText(sanitizeFailureDetail(failure.detail), 220);
  const fields = [`failureKind=${failure.kind}`];
  if (failure.code?.trim()) {
    fields.push(`code=${cleanInlineFailureText(failure.code, 64)}`);
  }
  if (failure.resetsAt?.trim()) {
    fields.push(`resetsAt=${cleanInlineFailureText(failure.resetsAt, 64)}`);
  }
  if (detail) {
    fields.push(`detail=${JSON.stringify(detail)}`);
  }
  return fields;
}

const CHANNEL_UNAVAILABLE_CODES = new Set([
  'provider_not_found',
  'provider_removed',
  'provider_disabled',
  'channel_unavailable',
  'model_not_supported',
  'unsupported_model',
  'model_incompatible',
  'invalid_model',
  'reply_settings_invalid',
]);

const CHANNEL_UNAVAILABLE_DETAIL_PATTERN =
  /\b(provider[_\s-]*(not[_\s-]*found|removed|deleted|disabled|unavailable)|model\b.{0,48}\b(not\s+supported|unsupported|incompatible|not\s+found)|unsupported\s+model|invalid\s+model|not\s+supported\s+when\s+using)\b|通道(已移除|不存在|不可用)|模型(不支持|不兼容|不可用)/i;

export type FailureDisposalKind =
  | 'switch_channel'
  | 'rate_limited'
  | 'context_overflow'
  | 'inspect_first';

export interface FailureGuidanceTarget {
  childSessionId?: string;
  sessionId?: string;
  lastFailure?: SessionTurnFailure;
  lastChildActivity?: Activity['state'];
}

export function classifyFailureDisposal(failure?: SessionTurnFailure): FailureDisposalKind {
  if (!failure) return 'inspect_first';
  if (failure.kind === 'quota_exhausted' || failure.kind === 'auth_required') {
    return 'switch_channel';
  }
  if (failure.kind === 'rate_limited') return 'rate_limited';
  if (failure.kind === 'context_overflow') return 'context_overflow';
  const code = failure.code?.trim().toLowerCase();
  if (code && CHANNEL_UNAVAILABLE_CODES.has(code)) return 'switch_channel';
  const detail = sanitizeFailureDetail(failure.detail);
  if (detail && CHANNEL_UNAVAILABLE_DETAIL_PATTERN.test(detail)) return 'switch_channel';
  return 'inspect_first';
}

function targetSessionId(item: FailureGuidanceTarget): string | undefined {
  return item.childSessionId?.trim() || item.sessionId?.trim() || undefined;
}

function formatSwitchReason(failure: SessionTurnFailure): string {
  if (failure.kind === 'quota_exhausted') return '额度耗尽（failureKind=quota_exhausted）';
  if (failure.kind === 'auth_required') return '鉴权失效（failureKind=auth_required）';
  const code = failure.code?.trim().toLowerCase();
  if (code && code.includes('provider')) return `通道移除或不可用（code=${failure.code}）`;
  if (code && (code.includes('model') || code === 'reply_settings_invalid')) {
    return `模型与当前通道/账号不兼容（code=${failure.code}）`;
  }
  return '原通道或模型不可用';
}

export function formatCallbackFailureAlerts(items: readonly FailureGuidanceTarget[]): string[] {
  const alerts: string[] = [];
  for (const item of items) {
    const isFailed = Boolean(item.lastFailure) || item.lastChildActivity === 'failed';
    if (!isFailed) continue;
    const sid = targetSessionId(item);
    const sidPrefix = sid ? `sessionId=${sid}：` : '';
    const refHint = sid
      ? `contextRefs.sessionIds=[${JSON.stringify(sid)}]`
      : 'contextRefs.sessionIds';
    const disposal = classifyFailureDisposal(item.lastFailure);
    if (disposal === 'switch_channel' && item.lastFailure) {
      alerts.push(
        `失败改派（${sidPrefix}${formatSwitchReason(item.lastFailure)}）：停止向原会话续发 session_send，改用健康通道 matter_dispatch 新建子会话并通过 ${refHint} 引用原进展。`,
      );
    } else if (disposal === 'rate_limited') {
      alerts.push(
        `限流提示（${sidPrefix}failureKind=rate_limited）：该通道触发限流，请勿短时间反复重撞，建议稍候重试或改用其他健康通道。`,
      );
    } else if (disposal === 'context_overflow') {
      alerts.push(
        `上下文超限（${sidPrefix}failureKind=context_overflow）：建议改用 matter_dispatch 新建子会话并通过 ${refHint} 引用原进展继续。`,
      );
    } else {
      alerts.push(
        `失败待核实（${sidPrefix}failureKind=${item.lastFailure?.kind ?? 'unknown'}）：失败原因不明，请先用 session_read 核实具体报错，再决定继续复用原会话或改用健康通道 matter_dispatch 新建子会话（取消回收可用 pier matter cancel <id>）。`,
      );
    }
  }
  return alerts;
}

export function formatCallbackActionLine(
  items: readonly FailureGuidanceTarget[],
  allCleanReceipts: boolean,
): string {
  const hasChannelSwitch = items.some(
    (item) =>
      Boolean(item.lastFailure) && classifyFailureDisposal(item.lastFailure) === 'switch_channel',
  );
  const verifyPart = allCleanReceipts
    ? '验收：回执齐全可直接决策（仅异常或 P0/P1 时按需 session_read）'
    : '验收：缺回执或有异常/P0-P1 项请按需 session_read 并用 matter_session_note 更新';
  const continuePart = hasChannelSwitch
    ? '续聊：仅对健康且原通道可用的会话使用 session_send；因通道移除/模型不兼容/额度耗尽/鉴权失效而失败的会话停止续发 session_send，改用健康通道 matter_dispatch 新建子会话并通过 contextRefs.sessionIds 引用原进展'
    : '续聊 session_send';
  return `${verifyPart}；${continuePart}；收口 matter_delegate(status="completed") / pier matter delegation <delegationId> --status completed；沉淀 matter_memory_upsert / pier matter memory；升级 matter_escalate / pier matter escalate <delegationId> --reason ...。`;
}

export function resolveActiveChildFailure(params: {
  lastChildActivity?: Activity['state'];
  detail?: Detail;
  session?: Session;
  persistedFailure?: SessionTurnFailure;
  cachedFailure?: SessionTurnFailure;
}): SessionTurnFailure | undefined {
  const { lastChildActivity, detail, session, persistedFailure, cachedFailure } = params;
  const detailFailure = detail?.lastFailure ?? detail?.session.lastFailure;
  const isFailed =
    lastChildActivity === 'failed' ||
    detail?.session.activity.state === 'failed' ||
    Boolean(detailFailure);
  if (!isFailed) return undefined;
  return detailFailure ?? session?.lastFailure ?? persistedFailure ?? cachedFailure;
}
