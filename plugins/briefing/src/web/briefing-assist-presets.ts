import type { PierCoordinatorAssistRequest } from '@ai-pier/core/plugin';
import { pick, type BriefingMemoryEntry, type InboxFilterRule } from './types.ts';

export interface BriefingAssistPreset {
  id: string;
  label: string;
  intent: string;
  description?: string;
  icon?: string;
  delivery?: PierCoordinatorAssistRequest['delivery'];
}

export {
  buildBriefingStateSummary,
  describeRuleAction,
  describeRuleSummary,
  getRuleCapabilityLabels,
  type BriefingAssistSummaryInput,
} from './briefing-rule-summary.ts';

export function getHomeAssistPresets(isEn: boolean): readonly BriefingAssistPreset[] {
  return [
    {
      id: 'by-project-cwd',
      label: pick(isEn, '按项目/目录收', 'Route by project dir'),
      icon: 'compass',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我配一条收件箱规则：按项目目录筛选我关心的会话消息（请先看当前规则，再问我具体目录路径和处理方式）',
        'Set up an inbox routing rule for specific project directories. Inspect current rules first, then confirm the directory paths and action with me.',
      ),
    },
    {
      id: 'route-to-session',
      label: pick(isEn, '指定路由目标会话', 'Route to target session'),
      icon: 'sync',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我把特定来源会话的消息路由到我指定的某个会话来分拣，请先列出现有会话并和我确认来源条件与目标会话',
        'Route messages from specific source sessions to a chosen target session for triage. List available sessions and confirm source and target with me.',
      ),
    },
    {
      id: 'mute-session-keyword',
      label: pick(isEn, '屏蔽某会话/关键词', 'Mute session / keyword'),
      icon: 'shield',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我屏蔽掉不想打扰我的会话或例行关键词（零 Token 直接静音），请先和我确认要排除的会话名或关键词',
        'Create a zero-token mute rule for noisy sessions or routine keywords. Ask me which sessions or keywords to exclude first.',
      ),
    },
    {
      id: 'teach-habit',
      label: pick(isEn, '教分拣习惯', 'Teach triage habits'),
      icon: 'sparkles',
      delivery: 'draft',
      intent: pick(
        isEn,
        '我想教收件箱我的分拣偏好（哪些自动过滤、哪些待过目、哪些必须留给我拍板），请帮我归纳并保存为策略记忆',
        'I want to teach my triage preferences (what to filter, review, or always escalate). Help summarize and save them as policy memories.',
      ),
    },
    {
      id: 'tune-batching',
      label: pick(isEn, '调合批频率', 'Tune batching'),
      icon: 'sliders',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我查看并调整收件箱的防抖合批窗口、最大等待时间、单批条数和自动代回边界',
        'Inspect and tune my inbox debounce window, max wait time, max batch size, and auto-reply policy.',
      ),
    },
    {
      id: 'review-config',
      label: pick(isEn, '梳理当前配置', 'Review current setup'),
      icon: 'check',
      delivery: 'send-if-ready',
      intent: pick(
        isEn,
        '请帮我全面检查当前的会话收件箱配置（路由规则、分拣会话绑定、防抖合批参数与策略记忆），用大白话总结给我并指出可优化项',
        'Inspect my full Session Inbox configuration (routing rules, triage session binding, batching parameters, and policy memories), summarize it in plain language, and suggest improvements.',
      ),
    },
  ];
}

export function getUnboundAssistPresets(isEn: boolean): readonly BriefingAssistPreset[] {
  return [
    {
      id: 'setup-inbox-all',
      label: pick(isEn, '帮我一键配好收件箱', 'Set up my inbox'),
      icon: 'sparkles',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我配置好会话收件箱：先查看当前会话列表、现有规则与配置，再帮我决定绑定哪个分拣会话以及是否需要调整接收规则',
        'Help me set up my Session Inbox: inspect current sessions, rules, and config, then recommend which session to bind for triage and any rule adjustments.',
      ),
    },
    {
      id: 'setup-by-cwd',
      label: pick(isEn, '只收特定项目目录', 'Only watch a project dir'),
      icon: 'compass',
      delivery: 'draft',
      intent: pick(
        isEn,
        '我想只把特定项目目录的会话消息收到收件箱里，请先问我项目路径并帮我配好规则和分拣会话',
        'I only want inbox messages from specific project directories. Ask me for the directory paths and configure the rules and triage session.',
      ),
    },
    {
      id: 'review-unbound',
      label: pick(isEn, '先梳理现状给建议', 'Inspect & recommend'),
      icon: 'check',
      delivery: 'send-if-ready',
      intent: pick(
        isEn,
        '请检查我当前的会话收件箱状态和默认规则，给我一套清晰简洁的初始化配置建议',
        'Inspect my current Session Inbox status and default rules, and recommend a clean initial setup.',
      ),
    },
  ];
}

export function getRulesAssistPresets(isEn: boolean): readonly BriefingAssistPreset[] {
  return [
    {
      id: 'rule-by-cwd',
      label: pick(isEn, '按项目目录收', 'Match project dir'),
      icon: 'compass',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我新增一条按项目目录前缀匹配的路由规则，请先问我目录路径、优先级以及要路由到哪个会话',
        'Add a routing rule matching project directory prefixes. Confirm the paths, priority, and target session with me.',
      ),
    },
    {
      id: 'rule-target-session',
      label: pick(isEn, '路由到指定会话', 'Route to a session'),
      icon: 'sync',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我把某类来源会话路由到指定目标会话处理，请先看现有会话列表并和我确认匹配条件与目标会话',
        'Route a set of source sessions to a specific target session. Check available sessions and confirm criteria and target with me.',
      ),
    },
    {
      id: 'rule-mute',
      label: pick(isEn, '屏蔽会话/关键词', 'Mute session/keyword'),
      icon: 'shield',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我添加一条静音过滤规则（filter_out，0 Token），屏蔽指定会话或关键词，请先问我具体要屏蔽什么',
        'Add a zero-token filter_out rule to mute specific sessions or keywords. Ask me what to exclude.',
      ),
    },
    {
      id: 'rule-audit',
      label: pick(isEn, '诊断现有规则', 'Audit current rules'),
      icon: 'check',
      delivery: 'send-if-ready',
      intent: pick(
        isEn,
        '请列出我当前所有的收件箱路由规则（含优先级和命中顺序），帮我检查有没有冲突或冗余规则',
        'List all my current inbox routing rules with priorities and matching order, and check for conflicts or redundancies.',
      ),
    },
  ];
}

export function getBatchingAssistPresets(isEn: boolean): readonly BriefingAssistPreset[] {
  return [
    {
      id: 'batch-faster',
      label: pick(isEn, '调快响应（5s 防抖）', 'Faster response (5s)'),
      icon: 'bolt',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我把收件箱分拣调快一点（例如 5 秒防抖、15 秒最长等待），请先确认当前配置后再更新',
        'Make inbox triage more responsive (e.g. 5s debounce, 15s max wait). Check current config and update after confirming.',
      ),
    },
    {
      id: 'batch-calmer',
      label: pick(isEn, '降低打扰（延长合批）', 'Less noise (longer batch)'),
      icon: 'clock',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我调长合批防抖窗口以减少分拣频率（例如 30 秒防抖、90 秒最长等待），请先和我确认参数',
        'Reduce triage frequency with a longer batching window (e.g. 30s debounce, 90s max wait). Confirm values with me first.',
      ),
    },
    {
      id: 'batch-autoreply',
      label: pick(isEn, '调整自动代回边界', 'Adjust auto-reply boundary'),
      icon: 'shield',
      delivery: 'draft',
      intent: pick(
        isEn,
        '帮我评估并配置「允许分拣会话按策略自动代回」开关，说明风险边界后再由我确认是否开启',
        'Review and configure the auto-reply boundary setting. Explain the safety guardrails and confirm before changing.',
      ),
    },
  ];
}

export function getMemoryAssistPresets(isEn: boolean): readonly BriefingAssistPreset[] {
  return [
    {
      id: 'mem-filter-progress',
      label: pick(isEn, '纯进度同步自动过滤', 'Auto-filter progress updates'),
      icon: 'shield',
      delivery: 'draft',
      intent: pick(
        isEn,
        '请帮我新增一条策略记忆：纯过程进度播报、心跳同步、无阻塞的阶段汇报自动归入已过滤（filtered），不要占待我处理红点',
        'Save a policy memory: automatically classify routine progress updates and heartbeat syncs without blockers as filtered instead of action_needed.',
      ),
    },
    {
      id: 'mem-escalate-risk',
      label: pick(isEn, '发版/删表必须留给我拍板', 'Always escalate risky ops'),
      icon: 'bell',
      delivery: 'draft',
      intent: pick(
        isEn,
        '请帮我新增一条策略记忆：凡涉及线上发布、数据库变更/删表、权限或资金改动的消息，一律归入待我处理（action_needed）留给我亲自拍板，绝不自动代回',
        'Save a policy memory: always classify production releases, database schema/destructive changes, or permission changes as action_needed for my explicit decision and never auto-reply.',
      ),
    },
    {
      id: 'mem-quiet-hours',
      label: pick(isEn, '免打扰/优先级偏好', 'Quiet hours & priority'),
      icon: 'clock',
      delivery: 'draft',
      intent: pick(
        isEn,
        '我想设置收件箱的免打扰时段或项目优先级偏好，请先问我具体时间段和重点关注方向，再自动整理键名并写入策略记忆',
        'I want to configure quiet hours or project priority preferences. Ask me for the details, then choose a clean key and save it as a policy memory.',
      ),
    },
  ];
}

export function buildEditRuleIntent(
  rule: InboxFilterRule,
  isEn: boolean,
  summaryText: string,
): string {
  return pick(
    isEn,
    `请帮我修改路由规则「${rule.name}」（ID: ${rule.id}，优先级 P${rule.priority}，${rule.enabled ? '当前启用' : '当前停用'}；${summaryText}）。请先问我想怎么改，再用 pier briefing rules update ${rule.id} 更新它。`,
    `Help me modify routing rule "${rule.name}" (ID: ${rule.id}, priority P${rule.priority}, ${rule.enabled ? 'enabled' : 'disabled'}; ${summaryText}). Ask what I want to change, then update it via pier briefing rules update ${rule.id}.`,
  );
}

export function buildEditMemoryIntent(memory: BriefingMemoryEntry, isEn: boolean): string {
  return pick(
    isEn,
    `请帮我调整策略记忆「${memory.title}」（key: ${memory.key}），当前内容：${memory.content}。请先问我想怎么修改，再更新保存。`,
    `Help me update policy memory "${memory.title}" (key: ${memory.key}). Current content: ${memory.content}. Ask what to revise, then save it.`,
  );
}
