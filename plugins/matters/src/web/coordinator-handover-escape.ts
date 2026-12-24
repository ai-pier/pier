import {
  isAbnormalReadOnlyAccess,
  sanitizeFailureDetail,
  type ChannelQuotaExhaustion,
  type CreateCatalogChannel,
  type Detail,
  type SessionTurnFailure,
} from '@ai-pier/core';
import type {
  EffectiveMatterMemory,
  MatterDelegation,
  MatterMemberSummary,
  MatterMemoryEntry,
} from '../model.ts';

const OPEN_DELEGATION_STATUSES = new Set([
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
]);

const HIGH_PRIORITY_MEMORY_KEYS = new Map<string, number>([
  ['preferences', 0],
  ['decisions', 1],
  ['status', 2],
  ['progress', 3],
  ['context', 4],
  ['architecture', 5],
]);

export function formatResetTimeLabel(resetsAt: string | undefined): string | undefined {
  if (!resetsAt) return undefined;
  const parsed = new Date(resetsAt);
  if (Number.isNaN(parsed.getTime())) return undefined;
  const month = String(parsed.getMonth() + 1).padStart(2, '0');
  const day = String(parsed.getDate()).padStart(2, '0');
  const hours = String(parsed.getHours()).padStart(2, '0');
  const minutes = String(parsed.getMinutes()).padStart(2, '0');
  return `${month}/${day} ${hours}:${minutes}`;
}

export function isChannelExhaustedNow(
  exhaustion: ChannelQuotaExhaustion | undefined,
  nowMs = Date.now(),
): boolean {
  if (!exhaustion) return false;
  const expiresMs = Date.parse(exhaustion.expiresAt);
  if (Number.isFinite(expiresMs) && expiresMs <= nowMs) return false;
  if (exhaustion.resetsAt) {
    const resetMs = Date.parse(exhaustion.resetsAt);
    if (Number.isFinite(resetMs) && resetMs <= nowMs) return false;
  }
  return true;
}

export function isEscapeEligibleState(detail: Detail, lastFailure?: SessionTurnFailure): boolean {
  const effectiveFailure = lastFailure ?? detail.lastFailure ?? detail.session.lastFailure;
  const state = detail.session.activity.state;
  return Boolean(
    effectiveFailure ||
    state === 'failed' ||
    state === 'unknown' ||
    state === 'waiting-approval' ||
    state === 'waiting-input' ||
    detail.approvals?.length ||
    detail.staleApproval ||
    isAbnormalReadOnlyAccess(detail.access),
  );
}

export interface EscapeFailureBanner {
  tone: 'danger' | 'attention';
  headline: string;
  detail?: string;
}

export function formatEscapeFailureBanner(
  failure: SessionTurnFailure,
  isEn: boolean,
): EscapeFailureBanner {
  const resetLabel = formatResetTimeLabel(failure.resetsAt);
  const cleanDetail = sanitizeFailureDetail(failure.detail);
  switch (failure.kind) {
    case 'quota_exhausted':
      return {
        tone: 'attention',
        headline: resetLabel
          ? isEn
            ? `Lead quota exhausted · Resets ~${resetLabel}`
            : `原主控额度已耗尽 · 预计 ${resetLabel} 恢复`
          : isEn
            ? 'Lead quota exhausted'
            : '原主控额度已耗尽',
        detail: cleanDetail,
      };
    case 'rate_limited':
      return {
        tone: 'attention',
        headline: resetLabel
          ? isEn
            ? `Lead rate limited · Retry ~${resetLabel}`
            : `原主控触发限流 · 预计 ${resetLabel} 恢复`
          : isEn
            ? 'Lead rate limited'
            : '原主控触发限流',
        detail: cleanDetail,
      };
    case 'auth_required':
      return {
        tone: 'danger',
        headline: isEn ? 'Lead authentication required' : '原主控鉴权失效',
        detail: cleanDetail,
      };
    case 'context_overflow':
      return {
        tone: 'attention',
        headline: isEn ? 'Lead context limit reached' : '原主控上下文超出上限',
        detail: cleanDetail,
      };
    default:
      return {
        tone: 'danger',
        headline: isEn ? 'Lead turn failed' : '原主控本轮执行失败',
        detail: cleanDetail,
      };
  }
}

export function pickDefaultHandoverChannel(
  channels: readonly CreateCatalogChannel[],
  current: { agent: string; providerId: string },
  nowMs = Date.now(),
): CreateCatalogChannel | undefined {
  if (channels.length === 0) return undefined;
  const isCurrent = (ch: CreateCatalogChannel) =>
    ch.agent === current.agent && ch.providerId === current.providerId;
  const healthy = channels.filter((ch) => !isChannelExhaustedNow(ch.exhaustion, nowMs));
  const healthyOther = healthy.filter((ch) => !isCurrent(ch));
  if (healthyOther.length > 0) {
    return (
      healthyOther.find((ch) => ch.agent !== current.agent && ch.isDefaultGateway) ??
      healthyOther.find((ch) => ch.agent !== current.agent) ??
      healthyOther.find((ch) => ch.isDefaultGateway) ??
      healthyOther[0]
    );
  }
  if (healthy.length > 0) return healthy[0];
  return channels.find((ch) => !isCurrent(ch)) ?? channels[0];
}

function clipText(value: string, maxChars: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  return clean.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function pickTopMemoryLines(memory: EffectiveMatterMemory | undefined): string[] {
  if (!memory) return [];
  const rank = (entry: MatterMemoryEntry) => HIGH_PRIORITY_MEMORY_KEYS.get(entry.key) ?? 99;
  const ordered: Array<{ entry: MatterMemoryEntry; inherited: boolean }> = [];
  const seen = new Set<string>();
  for (const entry of [...memory.own].sort(
    (a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt),
  )) {
    if (ordered.length >= 6) break;
    seen.add(entry.key);
    ordered.push({ entry, inherited: false });
  }
  for (const group of [...memory.ancestors].reverse()) {
    for (const entry of [...group.entries].sort(
      (a, b) => rank(a) - rank(b) || b.updatedAt.localeCompare(a.updatedAt),
    )) {
      if (ordered.length >= 6) break;
      if (seen.has(entry.key)) continue;
      seen.add(entry.key);
      ordered.push({ entry, inherited: true });
    }
  }
  return ordered.map(({ entry, inherited }) => {
    const scope = inherited ? '继承' : '本事项';
    return `- [${scope}] ${entry.key}（${clipText(entry.title, 40)}）：${clipText(entry.content, 180)}`;
  });
}

export function buildDefaultHandoverNote(
  failure: SessionTurnFailure | undefined,
  isEn: boolean,
): string {
  if (!failure) {
    return isEn
      ? 'Handed over from stalled coordinator via Web escape strip.'
      : '原主控受阻，通过 Web 一键换新主控接棒。';
  }
  const resetLabel = formatResetTimeLabel(failure.resetsAt);
  if (failure.kind === 'quota_exhausted') {
    return isEn
      ? `Previous coordinator hit quota${resetLabel ? ` (resets ~${resetLabel})` : ''}; handed over to healthy channel.`
      : `原主控额度已耗尽${resetLabel ? `（预计 ${resetLabel} 恢复）` : ''}，已切换至健康通道接棒。`;
  }
  return isEn
    ? `Previous coordinator failed (${failure.kind}); handed over to new coordinator.`
    : `原主控执行失败（${failure.kind}），已切换至新主控接棒。`;
}

export function buildCoordinatorHandoverPrompt(params: {
  matterId: string;
  matterTitle: string;
  matterSummary?: string;
  sourceSessionId: string;
  sourceTitle: string;
  failure?: SessionTurnFailure;
  memory?: EffectiveMatterMemory;
  openDelegations: readonly MatterDelegation[];
  members?: readonly MatterMemberSummary[];
  instruction?: string;
  note?: string;
  isEn: boolean;
}): string {
  const {
    matterId,
    matterTitle,
    matterSummary,
    sourceSessionId,
    sourceTitle,
    failure,
    memory,
    openDelegations,
    members = [],
    instruction,
    note,
    isEn,
  } = params;
  const cleanTitle = sourceTitle.replace(/\s+/g, ' ').trim() || sourceSessionId;
  const reason = failure
    ? formatEscapeFailureBanner(failure, isEn).headline
    : isEn
      ? 'previous coordinator stalled or unavailable'
      : '原主控受阻需要接棒';
  const titleBySession = new Map(members.map((m) => [m.sessionId, m.title || m.sessionId]));
  const memoryLines = pickTopMemoryLines(memory);
  const delegationLines = openDelegations
    .filter((d) => OPEN_DELEGATION_STATUSES.has(d.status))
    .slice(0, 10)
    .map((d) => {
      const childTitle = clipText(titleBySession.get(d.childSessionId) || d.childSessionId, 48);
      const summary = d.lastSummary ? ` | 进展=${clipText(d.lastSummary, 100)}` : '';
      return `- [${d.status}] ${childTitle} (${d.childSessionId}) | delegationId=${d.id} | 目标=${clipText(d.goal, 120)}${summary}`;
    });

  const sections: string[] = [
    isEn
      ? `You are taking over as the new Matter Coordinator from @${cleanTitle} (reason: ${reason}). Do not repeat already-completed work; inherit ongoing delegations and continue driving the matter.`
      : `请作为新主控接棒 @${cleanTitle}（交接原因：${reason}）。请继承在途托管单与事项上下文继续统筹推进，不要重复已完成工作。`,
    '',
    `事项：${clipText(matterTitle, 100)} (id=${matterId})`,
  ];

  if (matterSummary?.trim()) {
    sections.push(`事项说明：${clipText(matterSummary, 220)}`);
  }
  if (failure) {
    const resetSuffix = failure.resetsAt ? ` | resetsAt=${failure.resetsAt}` : '';
    sections.push(
      `交接故障：failureKind=${failure.kind}${resetSuffix} | detail=${clipText(sanitizeFailureDetail(failure.detail), 200)}`,
    );
  }
  if (note?.trim()) {
    sections.push(`交接备注：${clipText(note, 240)}`);
  }
  if (memoryLines.length > 0) {
    sections.push('', '共享记忆摘要（完整内容可按需读取 matter_context）：', ...memoryLines);
  }
  if (delegationLines.length > 0) {
    sections.push(
      '',
      `当前移交的未完结托管单（${delegationLines.length} 条）：`,
      ...delegationLines,
    );
  } else {
    sections.push('', '当前无未完结托管单。');
  }

  const trimmedInstruction = instruction?.trim();
  if (trimmedInstruction) {
    sections.push(
      '',
      isEn ? 'Last unfinished user request to continue:' : '原主控最后一条未完成的用户诉求：',
      trimmedInstruction,
    );
  }

  return sections.join('\n');
}

export function generateUuid(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}
