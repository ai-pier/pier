import { z } from 'zod';
import type { MatterContextMode, MatterDelegation, MatterMemberSummary } from './model.ts';

export const handoverLimits = {
  noteChars: 2000,
  maxRecentCompletedMembers: 8,
  maxDelegationsInCard: 20,
  maxMemoryKeysInCard: 16,
} as const;

export const handoverCoordinatorRequestSchema = z.strictObject({
  toSessionId: z.string().trim().min(1).max(200).describe('接任主控的目标会话完整 ID。'),
  fromSessionId: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .optional()
    .describe('可选原主控会话 ID；省略时自动降级本事项除目标主控外的全部现有主控。'),
  note: z
    .string()
    .max(handoverLimits.noteChars)
    .optional()
    .describe('可选交接备注，将写入发给新主控的交接卡。'),
  notify: z
    .boolean()
    .default(true)
    .describe('是否向新旧主控发送交接通知与交接卡（默认 true，发送失败不会回滚已提交的交接）。'),
  askBrief: z
    .boolean()
    .default(false)
    .describe('是否在给旧主控的停手通知中附带提示：将未沉淀结论补记到共享记忆。'),
  requestId: z.uuid().optional().describe('可选请求标识，用于幂等通知去重与日志追踪。'),
});

export type HandoverCoordinatorInput = {
  toSessionId: string;
  fromSessionId?: string;
  note?: string;
  notify?: boolean;
  askBrief?: boolean;
  requestId?: string;
};

export interface StoreHandoverCoordinatorInput {
  toSessionId: string;
  fromSessionId?: string;
  contextMode?: MatterContextMode;
}

export interface StoreHandoverCoordinatorResult {
  matterId: string;
  toSessionId: string;
  demotedCoordinatorIds: string[];
  transferredDelegations: MatterDelegation[];
  alreadySoleCoordinator: boolean;
  releasedSupervisors: string[];
}

export interface HandoverNotificationStatus {
  sessionId: string;
  role: 'from' | 'to';
  status: 'sent' | 'failed' | 'skipped';
  requestId?: string;
  errorCode?: string;
  errorMessage?: string;
}

export interface HandoverCoordinatorResult {
  matterId: string;
  toSessionId: string;
  demotedCoordinatorIds: string[];
  transferredDelegations: MatterDelegation[];
  alreadySoleCoordinator: boolean;
  notifications: HandoverNotificationStatus[];
}

const HANDOVER_OPEN = '<pier-matter-handover>';
const HANDOVER_CLOSE = '</pier-matter-handover>';

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function formatHandoverOldCoordinatorNotice(input: {
  matterId: string;
  matterTitle: string;
  toSessionId: string;
  toSessionTitle?: string;
  transferredCount: number;
  askBrief?: boolean;
  note?: string;
}): string {
  const targetLabel =
    input.toSessionTitle && input.toSessionTitle !== input.toSessionId
      ? `${cleanInline(input.toSessionTitle, 80)} (${input.toSessionId})`
      : input.toSessionId;
  const lines = [
    `[事项主控交接通知] 事项「${cleanInline(input.matterTitle, 100)}」(id=${input.matterId}) 的主控权已交接给 ${targetLabel}。`,
    `你的会话角色已切换为普通成员（done），原归属你的 ${input.transferredCount} 条未完结托管单已自动转交新主控接管。`,
    '请立即停止对该事项派发新任务或继续修改共享工作树，避免与新主控产生冲突。',
  ];
  if (input.note?.trim()) {
    lines.push(`交接备注：${cleanInline(input.note, 400)}`);
  }
  if (input.askBrief) {
    lines.push(
      '如当前会话中还有尚未沉淀的关键进展、踩坑或待办结论，请只补充写入事项共享记忆（matter_memory_upsert / pier matter memory），不要再发起新的派发或改码操作。',
    );
  }
  return lines.join('\n');
}

export interface HandoverCardInput {
  matterId: string;
  matterTitle: string;
  matterSummary?: string;
  toSessionId: string;
  demotedCoordinatorIds: readonly string[];
  memoryKeys: readonly string[];
  transferredDelegations: readonly MatterDelegation[];
  childTitles?: ReadonlyMap<string, string>;
  recentCompletedMembers: readonly Pick<
    MatterMemberSummary,
    'sessionId' | 'title' | 'summary' | 'lastDigest' | 'workState'
  >[];
  note?: string;
}

export function formatHandoverCard(input: HandoverCardInput): string {
  const header = [
    `matter=${cleanInline(input.matterTitle, 100)}`,
    `id=${input.matterId}`,
    `to=${input.toSessionId}`,
    ...(input.demotedCoordinatorIds.length
      ? [`from=${input.demotedCoordinatorIds.join(',')}`]
      : []),
  ].join(' | ');
  const lines: string[] = [HANDOVER_OPEN, header];

  if (input.matterSummary?.trim()) {
    lines.push(`goal=${cleanInline(input.matterSummary, 300)}`);
  }
  if (input.memoryKeys.length > 0) {
    lines.push(
      `memory_keys=${input.memoryKeys.slice(0, handoverLimits.maxMemoryKeysInCard).join(', ')}`,
    );
  }
  if (input.note?.trim()) {
    lines.push(`note=${cleanInline(input.note, 600)}`);
  }

  const delegations = input.transferredDelegations.slice(0, handoverLimits.maxDelegationsInCard);
  lines.push(`transferred_delegations=${input.transferredDelegations.length}`);
  if (delegations.length > 0) {
    for (const d of delegations) {
      const childTitle = input.childTitles?.get(d.childSessionId) || d.childSessionId;
      const parts = [
        `  - delegationId=${d.id}`,
        `child=${cleanInline(childTitle, 60)}`,
        `childSessionId=${d.childSessionId}`,
        `status=${d.status}`,
        `rounds=${d.autoRounds}/${d.maxAutoRounds}`,
        `goal=${JSON.stringify(cleanInline(d.goal, 180))}`,
      ];
      if (d.lastSummary) {
        parts.push(`summary=${JSON.stringify(cleanInline(d.lastSummary, 160))}`);
      }
      lines.push(parts.join(' | '));
    }
    if (input.transferredDelegations.length > delegations.length) {
      lines.push(`  ... (+${input.transferredDelegations.length - delegations.length} more)`);
    }
  }

  const recent = input.recentCompletedMembers.slice(0, handoverLimits.maxRecentCompletedMembers);
  if (recent.length > 0) {
    lines.push(`recent_completed_members=${recent.length}`);
    for (const m of recent) {
      const digest = m.summary || m.lastDigest || '';
      const parts = [
        `  - sessionId=${m.sessionId}`,
        `title=${cleanInline(m.title, 60)}`,
        `workState=${m.workState}`,
      ];
      if (digest) parts.push(`summary=${JSON.stringify(cleanInline(digest, 180))}`);
      lines.push(parts.join(' | '));
    }
  }

  lines.push(HANDOVER_CLOSE);
  lines.push(
    '',
    '你已接任本事项主控会话（Coordinator）。以上为当前接管的非终态托管单与近期已完成子会话摘要，请勿重复派发已完成的任务。',
    '如需完整背景请调用 matter_context 或 pier matter show 读取共享记忆与花名册；处于 reviewing 的托管单将自动回调给你验收。',
  );
  return lines.join('\n');
}
