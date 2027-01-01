import { z } from 'zod';
import { formatCompactReceiptInline, type DeliveryReceipt } from './delivery-receipt.ts';
import type { MatterContextMode, MatterDelegation, MatterMemberSummary } from './model.ts';

export const handoverLimits = {
  noteChars: 2000,
  maxRecentCompletedMembers: 8,
  maxDelegationsInCard: 20,
  maxMemoryKeysInCard: 16,
  maxMemorySummariesInCard: 6,
  memoryPreviewChars: 220,
  maxOpenDecisions: 10,
  openDecisionChars: 240,
  maxActiveArtifacts: 12,
  activeArtifactChars: 200,
  maxWorktrees: 8,
  worktreeChars: 200,
  defaultCardMaxChars: 4800,
  minCardMaxChars: 800,
  maxCardMaxChars: 12_000,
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
  openDecisions: z
    .array(z.string().trim().min(1).max(handoverLimits.openDecisionChars))
    .max(handoverLimits.maxOpenDecisions)
    .optional()
    .describe('可选待拍板决策清单，将在交接卡中优先展示。'),
  activeArtifacts: z
    .array(z.string().trim().min(1).max(handoverLimits.activeArtifactChars))
    .max(handoverLimits.maxActiveArtifacts)
    .optional()
    .describe('可选活跃产物路径/说明摘要。'),
  worktrees: z
    .array(z.string().trim().min(1).max(handoverLimits.worktreeChars))
    .max(handoverLimits.maxWorktrees)
    .optional()
    .describe('可选活跃工作树/分支目录摘要。'),
  maxCardChars: z
    .number()
    .int()
    .min(handoverLimits.minCardMaxChars)
    .max(handoverLimits.maxCardMaxChars)
    .optional()
    .describe('可选交接卡总字符预算上限（默认 4800，范围 800-12000）。'),
  notify: z
    .boolean()
    .default(true)
    .describe('是否向新旧主控发送交接通知与交接卡（默认 true，发送失败不会回滚已提交的交接）。'),
  notifyIncoming: z
    .boolean()
    .default(true)
    .describe(
      '是否向新主控发送独立交接卡通知（默认 true；当交接元数据已合并进新建替代主控首轮提示时可传 false，避免与首轮并发触发 send_in_progress）。',
    ),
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
  openDecisions?: string[];
  activeArtifacts?: string[];
  worktrees?: string[];
  maxCardChars?: number;
  notify?: boolean;
  notifyIncoming?: boolean;
  askBrief?: boolean;
  requestId?: string;
  /** Internal flag: skip persisting a reverse SessionGroup sync intent (used when handover was initiated by SessionGroup onSwitched). */
  skipSessionGroupSync?: boolean;
};

export interface StoreHandoverCoordinatorInput {
  /** Native acknowledgements keyed by the durable delivery attempt, never by supervisor alone. */
  acceptedCallbackRequests?: ReadonlySet<string>;
  /** Internal lineage replay can transfer another link after the focused one. */
  preserveFocus?: boolean;
  toSessionId: string;
  fromSessionId?: string;
  contextMode?: MatterContextMode;
  /** Deterministic operation ID for the atomic SessionGroup reverse-sync intent. */
  requestId?: string;
  /** Reason stored on the atomic SessionGroup reverse-sync intent. */
  sessionGroupSyncReason?: string;
  /** Skip recording a reverse SessionGroup sync intent inside the handover transaction. */
  skipSessionGroupSync?: boolean;
}

export interface StoreHandoverCoordinatorResult {
  matterId: string;
  toSessionId: string;
  demotedCoordinatorIds: string[];
  transferredDelegations: MatterDelegation[];
  reboundDirectoryIds: string[];
  alreadySoleCoordinator: boolean;
  releasedSupervisors: string[];
  /** Atomically persisted reverse SessionGroup sync intent created inside the handover transaction. */
  pendingSessionGroupSync?: import('./store-session-group-sync.ts').MatterSessionGroupPendingSync;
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
  reboundDirectoryIds: string[];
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
  if (maxChars <= 0) return '';
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars === 1) return '…';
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

export interface HandoverMemorySummary {
  key: string;
  title?: string;
  preview: string;
  inherited?: boolean;
}

export interface HandoverCardInput {
  matterId: string;
  matterTitle: string;
  matterSummary?: string;
  toSessionId: string;
  demotedCoordinatorIds: readonly string[];
  memoryKeys: readonly string[];
  globalMemoryKeys?: readonly string[];
  memorySummaries?: readonly HandoverMemorySummary[];
  transferredDelegations: readonly MatterDelegation[];
  childTitles?: ReadonlyMap<string, string>;
  childReceipts?: ReadonlyMap<string, DeliveryReceipt>;
  recentCompletedMembers: readonly Pick<
    MatterMemberSummary,
    'sessionId' | 'title' | 'summary' | 'lastDigest' | 'workState' | 'receipt'
  >[];
  openDecisions?: readonly string[];
  activeArtifacts?: readonly string[];
  worktrees?: readonly string[];
  maxCardChars?: number;
  note?: string;
}

export interface FormattedHandoverCard {
  text: string;
  truncated: boolean;
  includedGlobalMemoryCount: number;
}

export function formatHandoverCard(input: HandoverCardInput): string {
  return formatHandoverCardWithMeta(input).text;
}

export function formatHandoverCardWithMeta(input: HandoverCardInput): FormattedHandoverCard {
  const maxChars = Math.min(
    handoverLimits.maxCardMaxChars,
    Math.max(
      handoverLimits.minCardMaxChars,
      input.maxCardChars ?? handoverLimits.defaultCardMaxChars,
    ),
  );
  const fullFooter = [
    HANDOVER_CLOSE,
    '',
    '你已接任本事项主控会话（Coordinator）。以上为当前接管的非终态托管单、高优共享记忆与近期交付摘要，请勿重复派发已完成任务。',
    '如需完整背景请按需调用 matter_context 或 pier matter show；处于 reviewing 的托管单将自动回调给你验收。',
  ];
  const compactFooter = [
    HANDOVER_CLOSE,
    '',
    '你已接任主控（Coordinator），请按需调用 matter_context 或 pier matter show 查看完整背景；reviewing 托管单将自动回调。',
  ];
  const footer = maxChars <= 1000 ? compactFooter : fullFooter;
  const footerText = footer.join('\n');
  const footerChars = footerText.length + 1;
  const truncationMarker = '  ... (truncated to fit budget)';

  const fromList = input.demotedCoordinatorIds.slice(0, 4);
  const fromSuffix =
    input.demotedCoordinatorIds.length > fromList.length
      ? `,+${input.demotedCoordinatorIds.length - fromList.length}`
      : '';
  const rawHeader = [
    `matter=${cleanInline(input.matterTitle, 100)}`,
    `id=${cleanInline(input.matterId, 128)}`,
    `to=${cleanInline(input.toSessionId, 120)}`,
    ...(fromList.length ? [`from=${cleanInline(fromList.join(',') + fromSuffix, 160)}`] : []),
  ].join(' | ');
  const maxHeaderChars = Math.max(40, maxChars - HANDOVER_OPEN.length - 1 - footerChars - 1);
  const header = cleanInline(rawHeader, maxHeaderChars);

  const lines: string[] = [HANDOVER_OPEN, header];
  let usedChars = lines.join('\n').length + footerChars;
  let truncated = false;

  const tryPush = (line: string): boolean => {
    const cost = line.length + 1;
    if (usedChars + cost + truncationMarker.length + 1 > maxChars) {
      truncated = true;
      return false;
    }
    lines.push(line);
    usedChars += cost;
    return true;
  };

  const tryPushCapped = (prefix: string, rawValue: string, capChars: number) => {
    const room = maxChars - usedChars - truncationMarker.length - 2 - prefix.length;
    if (room < 12) {
      truncated = true;
      return;
    }
    const text = cleanInline(rawValue, Math.min(capChars, room));
    if (text) tryPush(`${prefix}${text}`);
  };

  if (input.matterSummary?.trim()) {
    tryPushCapped('goal=', input.matterSummary, 260);
  }
  if (input.memoryKeys.length > 0 && !truncated) {
    tryPushCapped(
      'memory_keys=',
      input.memoryKeys.slice(0, handoverLimits.maxMemoryKeysInCard).join(', '),
      320,
    );
  }
  let includedGlobalMemoryCount = 0;
  const globalKeys = input.globalMemoryKeys ?? [];
  if (globalKeys.length > 0 && !truncated) {
    const prefix = 'global_memory_keys=';
    const maxCount = Math.min(globalKeys.length, handoverLimits.maxMemoryKeysInCard);
    const room = maxChars - usedChars - truncationMarker.length - 2 - prefix.length;
    const maxLineChars = Math.min(320, room);
    if (maxLineChars >= 12) {
      const fitted: string[] = [];
      let lineLen = 0;
      for (let i = 0; i < maxCount; i++) {
        const cleaned = cleanInline(globalKeys[i]!, 80);
        if (!cleaned) continue;
        const nextLen = fitted.length === 0 ? cleaned.length : lineLen + 2 + cleaned.length;
        if (nextLen > maxLineChars) break;
        fitted.push(cleaned);
        lineLen = nextLen;
      }
      if (fitted.length > 0 && tryPush(`${prefix}${fitted.join(', ')}`)) {
        includedGlobalMemoryCount = fitted.length;
      }
    } else {
      truncated = true;
    }
  }
  if (input.note?.trim() && !truncated) {
    tryPushCapped('note=', input.note, 500);
  }

  const decisions = (input.openDecisions ?? [])
    .map((d) => cleanInline(d, handoverLimits.openDecisionChars))
    .filter(Boolean)
    .slice(0, handoverLimits.maxOpenDecisions);
  if (decisions.length > 0 && !truncated && tryPush(`open_decisions=${decisions.length}`)) {
    for (const decision of decisions) {
      if (!tryPush(`  - ${decision}`)) break;
    }
  }

  const delegations = input.transferredDelegations.slice(0, handoverLimits.maxDelegationsInCard);
  if (!truncated && tryPush(`transferred_delegations=${input.transferredDelegations.length}`)) {
    let added = 0;
    for (const d of delegations) {
      const childTitle = input.childTitles?.get(d.childSessionId) || d.childSessionId;
      const receipt = d.receipt ?? input.childReceipts?.get(d.childSessionId);
      const parts = [
        `  - delegationId=${d.id}`,
        `child=${cleanInline(childTitle, 60)}`,
        `childSessionId=${d.childSessionId}`,
        `status=${d.status}`,
        `rounds=${d.autoRounds}/${d.maxAutoRounds}`,
        `goal=${JSON.stringify(cleanInline(d.goal, 160))}`,
      ];
      if (receipt) {
        parts.push(`receipt=${JSON.stringify(formatCompactReceiptInline(receipt, 180))}`);
      } else if (d.lastSummary) {
        parts.push(`summary=${JSON.stringify(cleanInline(d.lastSummary, 140))}`);
      }
      if (!tryPush(parts.join(' | '))) break;
      added += 1;
    }
    const omitted = input.transferredDelegations.length - added;
    if (omitted > 0 && !truncated) {
      tryPush(`  ... (+${omitted} more)`);
    }
  }

  const memSummaries = (input.memorySummaries ?? []).slice(
    0,
    handoverLimits.maxMemorySummariesInCard,
  );
  if (
    memSummaries.length > 0 &&
    !truncated &&
    tryPush(`memory_highlights=${memSummaries.length}`)
  ) {
    for (const item of memSummaries) {
      const label = item.title ? `${item.key} (${cleanInline(item.title, 48)})` : item.key;
      const tag = item.inherited ? ' [inherited]' : '';
      const preview = cleanInline(item.preview, handoverLimits.memoryPreviewChars);
      if (!tryPush(`  - ${label}${tag}: ${preview}`)) break;
    }
  }

  const worktrees = (input.worktrees ?? [])
    .map((w) => cleanInline(w, handoverLimits.worktreeChars))
    .filter(Boolean)
    .slice(0, handoverLimits.maxWorktrees);
  if (worktrees.length > 0 && !truncated && tryPush(`worktrees=${worktrees.length}`)) {
    for (const wt of worktrees) {
      if (!tryPush(`  - ${wt}`)) break;
    }
  }

  const artifacts = (input.activeArtifacts ?? [])
    .map((a) => cleanInline(a, handoverLimits.activeArtifactChars))
    .filter(Boolean)
    .slice(0, handoverLimits.maxActiveArtifacts);
  if (artifacts.length > 0 && !truncated && tryPush(`active_artifacts=${artifacts.length}`)) {
    for (const artifact of artifacts) {
      if (!tryPush(`  - ${artifact}`)) break;
    }
  }

  const recent = input.recentCompletedMembers.slice(0, handoverLimits.maxRecentCompletedMembers);
  if (recent.length > 0 && !truncated && tryPush(`recent_completed_members=${recent.length}`)) {
    for (const m of recent) {
      const parts = [
        `  - sessionId=${m.sessionId}`,
        `title=${cleanInline(m.title, 60)}`,
        `workState=${m.workState}`,
      ];
      if (m.receipt) {
        parts.push(`receipt=${JSON.stringify(formatCompactReceiptInline(m.receipt, 160))}`);
      } else {
        const digest = m.summary || m.lastDigest || '';
        if (digest) parts.push(`summary=${JSON.stringify(cleanInline(digest, 160))}`);
      }
      if (!tryPush(parts.join(' | '))) break;
    }
  }

  if (truncated && usedChars + truncationMarker.length + 1 <= maxChars) {
    lines.push(truncationMarker);
  }
  lines.push(...footer);
  return {
    text: lines.join('\n'),
    truncated,
    includedGlobalMemoryCount,
  };
}
