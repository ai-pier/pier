import type { Session } from '@ai-pier/core';
import {
  pick,
  type BriefingAvailableGroup,
  type BriefingCoordinatorSummary,
  type BriefingMemoryEntry,
  type BriefingQueueSnapshot,
  type InboxFilterRule,
  type InboxSourceRole,
} from './types.ts';

export interface BriefingAssistSummaryInput {
  isEn: boolean;
  rules: readonly InboxFilterRule[];
  memories: readonly BriefingMemoryEntry[];
  activeCoordinator: BriefingCoordinatorSummary | null;
  sessions: readonly Session[];
  queue: BriefingQueueSnapshot;
}

function sessionDisplayName(
  sessionId: string | undefined,
  sessions: readonly Session[],
): string | undefined {
  if (!sessionId) return undefined;
  const found = sessions.find((s) => s.id === sessionId);
  const title = found?.customTitle?.trim() || found?.title?.trim();
  return title || sessionId;
}

/**
 * Build a concise, plain-language state snapshot (<= 220 chars) so any agent
 * taking over configuration immediately understands the current inbox setup.
 */
export function buildBriefingStateSummary(input: BriefingAssistSummaryInput): string {
  const { isEn, rules, memories, activeCoordinator, sessions, queue } = input;
  const enabledRules = rules.filter((r) => r.enabled).length;
  const boundId = activeCoordinator?.coordinatorSessionId;
  const boundTitle =
    activeCoordinator?.coordinatorSession?.title?.trim() || sessionDisplayName(boundId, sessions);
  const debounce = activeCoordinator?.debounceSeconds ?? queue.debounceSeconds;
  const maxWait = activeCoordinator?.maxWaitSeconds ?? queue.maxWaitSeconds;
  const maxBatch = activeCoordinator?.maxBatchSize ?? queue.maxBatchSize;
  const autoReply = Boolean(activeCoordinator?.allowAutoReply);

  if (isEn) {
    return [
      `${enabledRules} active ${enabledRules === 1 ? 'rule' : 'rules'}`,
      boundId ? `Triage: "${boundTitle}"` : 'Triage unbound',
      `${debounce}s/${maxWait}s/${maxBatch} batch`,
      autoReply ? 'Auto-reply on' : 'Auto-reply off',
      `${memories.length} ${memories.length === 1 ? 'memory' : 'memories'}`,
    ].join(' · ');
  }

  return [
    `${enabledRules} 条生效规则`,
    boundId ? `已绑分拣会话「${boundTitle}」` : '未绑默认分拣会话',
    `${debounce}s/${maxWait}s 防抖合批(${maxBatch}条)`,
    autoReply ? '自动代回开' : '自动代回关',
    `${memories.length} 条策略记忆`,
  ].join(' · ');
}

function roleLabel(role: InboxSourceRole, isEn: boolean): string {
  switch (role) {
    case 'lead':
      return pick(isEn, '主控会话', 'Lead');
    case 'member':
      return pick(isEn, '成员会话', 'Member');
    case 'standalone':
      return pick(isEn, '普通会话', 'Normal');
    case 'any_non_child':
      return pick(isEn, '全部非子会话', 'All non-child');
  }
}

export function describeRuleAction(
  rule: InboxFilterRule,
  isEn: boolean,
  sessionTitleById: ReadonlyMap<string, string>,
): string {
  if (rule.action === 'inbox_direct') {
    return pick(isEn, '直接入「待我处理」', 'Direct to Action Needed');
  }
  if (rule.action === 'filter_out') {
    return pick(isEn, '直接静音过滤（0 Token）', 'Mute / Filter Out (0 Token)');
  }
  if (rule.targetSessionId) {
    const targetName = sessionTitleById.get(rule.targetSessionId) ?? rule.targetSessionId;
    return pick(isEn, `交给会话「${targetName}」分拣`, `Route to "${targetName}"`);
  }
  return pick(isEn, '交给默认分拣会话', 'Default triage session');
}

/**
 * Convert a structured routing rule into a concise plain-language explanation
 * for display on mobile & desktop rule cards.
 */
export function describeRuleSummary(
  rule: InboxFilterRule,
  opts: {
    isEn: boolean;
    sessionTitleById: ReadonlyMap<string, string>;
    groupTitleById?: ReadonlyMap<string, string>;
    deviceNameById?: ReadonlyMap<string, string>;
  },
): string {
  const { isEn, sessionTitleById, groupTitleById, deviceNameById } = opts;
  const matchParts: string[] = [];

  if (rule.sourceRoles?.length) {
    matchParts.push(
      pick(isEn, '角色：', 'Roles: ') + rule.sourceRoles.map((r) => roleLabel(r, isEn)).join('、'),
    );
  }
  if (rule.agents?.length) {
    matchParts.push(`Agent: ${rule.agents.join(', ')}`);
  }
  if (rule.cwdPrefixes?.length) {
    matchParts.push(pick(isEn, '目录：', 'Dir: ') + rule.cwdPrefixes.join(', '));
  }
  if (rule.deviceIds?.length) {
    const names = rule.deviceIds.map((id) =>
      id === 'local' ? pick(isEn, '本机', 'Local') : (deviceNameById?.get(id) ?? id),
    );
    matchParts.push(pick(isEn, '设备：', 'Devices: ') + names.join('、'));
  }
  if (rule.groupIds?.length) {
    const names = rule.groupIds.map((id) => groupTitleById?.get(id) ?? id);
    matchParts.push(pick(isEn, '分组：', 'Groups: ') + names.join('、'));
  }
  if (rule.includeSessionIds?.length) {
    const names = rule.includeSessionIds.map((id) => sessionTitleById.get(id) ?? id);
    matchParts.push(pick(isEn, '指定会话：', 'Sessions: ') + names.join('、'));
  }
  if (rule.excludeSessionIds?.length) {
    const names = rule.excludeSessionIds.map((id) => sessionTitleById.get(id) ?? id);
    matchParts.push(pick(isEn, '排除会话：', 'Exclude: ') + names.join('、'));
  }
  if (rule.matchKeywords?.length) {
    matchParts.push(pick(isEn, '含关键词：', 'Match: ') + rule.matchKeywords.join(' / '));
  }
  if (rule.ignoreKeywords?.length) {
    matchParts.push(pick(isEn, '忽略词：', 'Ignore: ') + rule.ignoreKeywords.join(' / '));
  }

  const matchText =
    matchParts.length > 0
      ? matchParts.join(' · ')
      : pick(
          isEn,
          '有拓扑收主控、无拓扑收普通会话',
          'Lead sessions with topology, normal sessions without',
        );
  const actionText = describeRuleAction(rule, isEn, sessionTitleById);
  return pick(
    isEn,
    `命中：${matchText} → 动作：${actionText}`,
    `Match: ${matchText} → Action: ${actionText}`,
  );
}

export function getRuleCapabilityLabels(
  isEn: boolean,
  hasTopology: boolean,
  availableGroups: readonly BriefingAvailableGroup[],
): readonly string[] {
  const showGroups = hasTopology || availableGroups.length > 0;
  return isEn
    ? [
        'Session Roles',
        'Agent',
        'Project Dir',
        'Device',
        ...(showGroups ? ['Groups'] : []),
        'Keywords',
        'Target Session',
        'Batching & Auto-Reply',
      ]
    : [
        '来源角色',
        'Agent',
        '项目目录',
        '设备',
        ...(showGroups ? ['分组'] : []),
        '关键词',
        '路由目标会话',
        '节流与自动代回',
      ];
}
