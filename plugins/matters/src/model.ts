import { z } from 'zod';
import { PierError, resolveInheritedPermissionMode } from '@ai-pier/core';
import type { Activity, Agent, PierMcpAccess, Receipt, ReplySettings } from '@ai-pier/core';
import type { ColdStartLocale } from './cold-start.ts';

export { resolveInheritedPermissionMode };

export const matterStatuses = ['active', 'archived'] as const;
export type MatterStatus = (typeof matterStatuses)[number];

export const matterSessionRoles = ['member', 'coordinator'] as const;
export type MatterSessionRole = (typeof matterSessionRoles)[number];

export const matterSessionWorkStates = ['active', 'done', 'archived'] as const;
export type MatterSessionWorkState = (typeof matterSessionWorkStates)[number];
export const matterSessionIndexStatuses = ['fresh', 'stale', 'unindexed'] as const;
export type MatterSessionIndexStatus = (typeof matterSessionIndexStatuses)[number];

export const matterContextModes = ['organize', 'collaborate'] as const;
export type MatterContextMode = (typeof matterContextModes)[number];

export const delegationStatuses = [
  'active',
  'reviewing',
  'waiting-approval',
  'needs-human',
  'paused-by-human',
  'completed',
  'cancelled',
] as const;
export type DelegationStatus = (typeof delegationStatuses)[number];

export const matterMemoryKeyPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const matterLimits = {
  sessionSummaryChars: 500,
  maxSessionTags: 8,
  sessionTagChars: 40,
  sessionDigestChars: 400,
  replyPreviewChars: 100,
  titleChars: 120,
  summaryChars: 2000,
  envelopeMemoryKeys: 12,
  memoryTitleChars: 120,
  memoryContentChars: 16_000,
  goalChars: 1000,
  acceptanceChars: 2000,
  maxAutoRounds: 10,
  defaultMaxAutoRounds: 3,
  maxDepth: 16,
  escalationReasonChars: 1000,
  maxEscalationOptions: 6,
  escalationOptionChars: 200,
  escalationCustomReplyChars: 1000,
} as const;

export const matterDefaultPermissionModes = ['full-access', 'auto', 'ask', 'read-only'] as const;
export type MatterDefaultPermissionMode = (typeof matterDefaultPermissionModes)[number];

export const matterGrantModes = ['read-only', 'collaborate'] as const;
export type MatterGrantMode = (typeof matterGrantModes)[number];

export interface MatterGrantSummary {
  grantId: string;
  matterId: string;
  mode: MatterGrantMode;
  subject?: string;
  issuedBy?: string;
  expiresAt: string;
  createdAt: string;
}

export interface IssuedMatterGrant extends MatterGrantSummary {
  token: string;
}

export interface IssueMatterGrantInput {
  mode?: MatterGrantMode;
  /** Lifetime in seconds (default 3600, min 1, max 2592000). */
  ttlSeconds?: number;
  subject?: string;
}

export interface MatterPolicy {
  defaultMaxAutoRounds: number;
  autoWakeSupervisors: boolean;
  defaultPermissionMode?: MatterDefaultPermissionMode;
}

export interface MatterPolicyInput {
  defaultMaxAutoRounds?: number;
  autoWakeSupervisors?: boolean;
  defaultPermissionMode?: MatterDefaultPermissionMode | null;
}

export interface Matter {
  id: string;
  parentId: string | null;
  title: string;
  summary: string;
  status: MatterStatus;
  ownerId?: string;
  scopeKey?: string;
  policy: MatterPolicy;
  createdAt: string;
  updatedAt: string;
}

export function defaultMatterContextMode(role: MatterSessionRole = 'member'): MatterContextMode {
  return role === 'coordinator' ? 'collaborate' : 'organize';
}

export interface UpdateMatterSessionIndexInput {
  summary?: string | null;
  tags?: string[];
  workState?: MatterSessionWorkState;
  indexedSessionUpdatedAt?: string;
  indexedBy?: string;
}

export interface MatterRosterSummary {
  total: number;
  returned: number;
  active: number;
  dirty: number;
  fresh: number;
  stale: number;
  unindexed: number;
  done: number;
  archived: number;
  running: number;
}

export interface MatterContextFilter {
  query?: string;
  onlyActive?: boolean;
  includeDescendants?: boolean;
}

export function computeMatterSessionIndexStatus({
  summary,
  workState,
  indexedSessionUpdatedAt,
  sessionUpdatedAt,
}: {
  summary?: string | null;
  workState: MatterSessionWorkState;
  indexedSessionUpdatedAt?: string;
  sessionUpdatedAt?: string;
}): { indexStatus: MatterSessionIndexStatus; dirty: boolean } {
  let indexStatus: MatterSessionIndexStatus = 'unindexed';
  if (summary?.trim()) {
    indexStatus =
      indexedSessionUpdatedAt &&
      (!sessionUpdatedAt || compareMatterTimestamps(sessionUpdatedAt, indexedSessionUpdatedAt) <= 0)
        ? 'fresh'
        : 'stale';
  }
  return {
    indexStatus,
    dirty: indexStatus === 'stale' || (indexStatus === 'unindexed' && workState === 'active'),
  };
}

export function compareMatterTimestamps(a: string, b: string) {
  const iso = /^\d{4}-\d{2}-\d{2}(?:T|$)/;
  if (iso.test(a) && iso.test(b)) {
    const diff = Date.parse(a) - Date.parse(b);
    if (!Number.isNaN(diff)) return diff;
  }
  return a === b ? 0 : a < b ? -1 : 1;
}

export function matchesMatterMember(member: MatterMemberSummary, filter: MatterContextFilter) {
  if (filter.onlyActive && member.workState !== 'active') return false;
  const query = filter.query?.trim().toLowerCase();
  return (
    !query ||
    [
      member.title,
      member.summary,
      ...(member.tags ?? []),
      member.lastDigest,
      member.cwd,
      member.sessionId,
      member.matterTitle,
    ].some((value) => value?.toLowerCase().includes(query))
  );
}

interface MatterSessionIndex {
  summary?: string;
  tags?: string[];
  workState: MatterSessionWorkState;
  lastDigest?: string;
  indexedSessionUpdatedAt?: string;
  indexedAt?: string;
}

export interface MatterSessionBinding extends MatterSessionIndex {
  indexedBy?: string;
  sessionId: string;
  matterId: string;
  role: MatterSessionRole;
  contextMode: MatterContextMode;
  introducedSignature?: string;
  lastReplyAt?: string;
  lastReplyPreview?: string;
  joinedAt: string;
  updatedAt: string;
}

export interface MatterMemoryEntry {
  id: string;
  matterId: string;
  key: string;
  title: string;
  content: string;
  updatedBy?: string;
  updatedAt: string;
}

export interface InheritedMemoryGroup {
  matterId: string;
  matterTitle: string;
  depth: number;
  entries: MatterMemoryEntry[];
}

export interface EffectiveMatterMemory {
  matterId: string;
  ancestors: InheritedMemoryGroup[];
  own: MatterMemoryEntry[];
}

export interface MatterEscalation {
  reason: string;
  options?: string[];
  raisedBy: string;
  raisedAt: string;
  escalationRevision?: number;
  resolvedAt?: string;
  resolution?: string;
  resolvedRequestId?: string;
  resolvedTarget?: 'child' | 'supervisor';
  resolvedOptionIndex?: number;
}

export interface MatterPendingEscalationClaim {
  requestId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  /** Structured option decision; absent for free-text decisions. */
  optionIndex?: number;
  /** Free-text decision; absent for structured option decisions. */
  customText?: string;
}

/** Exactly one of optionIndex / customText must be present for a resolution decision. */
export interface EscalationDecision {
  optionIndex?: number;
  customText?: string;
}

export interface MatterDelegation {
  id: string;
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  goal: string;
  acceptanceCriteria?: string;
  status: DelegationStatus;
  autoRounds: number;
  maxAutoRounds: number;
  lastChildActivity?: Activity['state'];
  lastSummary?: string;
  escalation?: MatterEscalation;
  escalationRevision: number;
  pendingEscalationClaim?: MatterPendingEscalationClaim;
  pendingCallback: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface ResolveDelegationEscalationInput {
  requestId: string;
  escalationRevision: number;
  target: 'child' | 'supervisor';
  /** Structured option decision; mutually exclusive with customText. */
  optionIndex?: number;
  /** Free-text decision; mutually exclusive with optionIndex. */
  customText?: string;
}

/** Trim and validate a human free-text decision. Returns undefined when empty/invalid? No — throws via caller. */
export function normalizeCustomEscalationText(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new PierError('invalid_request', '自定义拍板意见必须是文本。', 400);
  }
  const text = raw.trim();
  if (!text) {
    throw new PierError('invalid_request', '自定义拍板意见不能为空。', 400);
  }
  if (text.length > matterLimits.escalationCustomReplyChars) {
    throw new PierError(
      'invalid_request',
      `自定义拍板意见不能超过 ${matterLimits.escalationCustomReplyChars} 字。`,
      400,
    );
  }
  return text;
}

export interface CreateMatterContext {
  matterId: string;
  role?: MatterSessionRole;
  contextMode?: MatterContextMode;
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  maxAutoRounds?: number;
}

export interface MatterMemberSummary extends MatterSessionIndex {
  matterId?: string;
  matterTitle?: string;
  indexStatus: MatterSessionIndexStatus;
  dirty: boolean;
  sessionId: string;
  title: string;
  agent?: Agent;
  deviceId?: string;
  deviceName?: string;
  cwd?: string;
  activity?: Activity;
  role: MatterSessionRole;
  contextMode: MatterContextMode;
  roleIntroduced?: boolean;
  updatedAt?: string;
}

export interface MatterContextSnapshot {
  matter: Matter;
  ancestors: Pick<Matter, 'id' | 'parentId' | 'title' | 'summary'>[];
  children: Array<
    Pick<Matter, 'id' | 'parentId' | 'title' | 'summary' | 'status'> & {
      memberCount: number;
      coordinatorCount: number;
      activeDelegations: number;
      needsHumanCount: number;
    }
  >;
  memory: EffectiveMatterMemory;
  rosterSummary: MatterRosterSummary;
  filters?: MatterContextFilter;
  members: MatterMemberSummary[];
  delegations: MatterDelegation[];
  session?: {
    sessionId: string;
    role: MatterSessionRole;
    contextMode: MatterContextMode;
    supervisedBy: MatterDelegation[];
    supervising: MatterDelegation[];
  };
}

export interface MatterWorkspaceCapabilities {
  serverEscalationResolve: boolean;
}

export interface MatterWorkspaceSnapshot {
  enabled: true;
  revision: number;
  matters: Matter[];
  bindings: MatterSessionBinding[];
  delegations: MatterDelegation[];
  memoryCounts: Record<string, number>;
  capabilities?: MatterWorkspaceCapabilities;
}

export interface CreateMatterInput {
  title: string;
  parentId?: string | null;
  summary?: string;
  ownerId?: string;
  scopeKey?: string;
  policy?: MatterPolicyInput;
}

export interface BootstrapMatterMemoryInput {
  key?: string;
  title?: string;
  content: string;
  updatedBy?: string;
}

export interface BootstrapMatterInput extends CreateMatterInput {
  /** Mode A: promote an existing session in-place as coordinator (`role: 'coordinator'`, `contextMode: 'collaborate'`). */
  coordinatorSessionId?: string;
  /** Mode B: launch a brand-new coordinator session immediately with this initial prompt/goal. */
  prompt?: string;
  /** Mode B (cold-start): launch a brand-new coordinator with the default onboarding prompt when `prompt` is omitted or blank. */
  launchCoordinator?: boolean;
  /** Language locale for generated cold-start coordinator prompt. */
  locale?: ColdStartLocale;
  agent?: Agent;
  cwd?: string;
  deviceId?: string;
  permissionMode?: string;
  provider?: string;
  model?: string;
  effort?: string;
  settings?: ReplySettings;
  pierMcp?: PierMcpAccess;
  requestId?: string;
  /** Optional initial shared memory written synchronously when bootstrapping (defaults to key: 'context'). */
  initialMemory?: BootstrapMatterMemoryInput;
}

export interface BootstrapMatterResult {
  matter: Matter;
  coordinatorSessionId?: string;
  binding?: MatterSessionBinding;
  memory?: MatterMemoryEntry;
  receipt?: Receipt;
}

export interface UpdateMatterInput {
  title?: string;
  parentId?: string | null;
  summary?: string;
  status?: MatterStatus;
  scopeKey?: string | null;
  policy?: MatterPolicyInput;
}

export interface AssignMatterSessionInput {
  sessionId: string;
  role?: MatterSessionRole;
  contextMode?: MatterContextMode;
}

export interface UpsertMatterMemoryInput {
  key: string;
  title: string;
  content: string;
  updatedBy?: string;
}

export interface CreateDelegationInput {
  matterId: string;
  supervisorSessionId: string;
  childSessionId: string;
  goal: string;
  acceptanceCriteria?: string;
  maxAutoRounds?: number;
}

export interface UpdateDelegationInput {
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  status?: DelegationStatus;
  maxAutoRounds?: number;
  lastSummary?: string;
  escalation?: MatterEscalation | null;
  resetAutoRounds?: boolean;
}

export interface MatterEnvelopeInfo {
  matterId: string;
  matterTitle: string;
  ancestorTitles?: readonly string[];
  role: MatterSessionRole;
  supervisorSessionId?: string;
  goal?: string;
  acceptanceCriteria?: string;
  memoryKeys?: readonly string[];
  hasMcp: boolean;
}

export interface ParsedMatterEnvelope {
  matterId: string;
  matterTitle: string;
  role: MatterSessionRole;
  supervisorSessionId?: string;
  path?: string;
}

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
  digest: string;
  escalationReason?: string;
  escalationOptions?: readonly string[];
}

const MATTER_OPEN = '<pier-matter>';
const MATTER_CLOSE = '</pier-matter>';
const MATTER_REGEX = /\n*<pier-matter>\n([\s\S]*?)\n<\/pier-matter>\s*$/;

const CALLBACK_OPEN = '<pier-matter-events>';
const CALLBACK_CLOSE = '</pier-matter-events>';
const CALLBACK_REGEX = /^<pier-matter-events>\n([\s\S]*?)\n<\/pier-matter-events>/;

function cleanInline(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/**
 * Append a compact, strictly opt-in <pier-matter> pointer ONLY on the initial turn
 * of an actively collaborating session inside a Matter. Full memory stays pull-based via MCP.
 */
export function formatMatterEnvelope(text: string, info: MatterEnvelopeInfo): string {
  const pathParts = [...(info.ancestorTitles ?? []), info.matterTitle].map((t) =>
    cleanInline(t, 80),
  );
  const headerParts = [
    `matter=${cleanInline(info.matterTitle, 100)}`,
    `id=${info.matterId}`,
    `role=${info.role}`,
  ];
  if (pathParts.length > 1) headerParts.push(`path=${pathParts.join(' / ')}`);
  if (info.supervisorSessionId) headerParts.push(`supervisor=${info.supervisorSessionId}`);

  const lines: string[] = [headerParts.join(' | ')];
  if (info.goal) lines.push(`goal=${cleanInline(info.goal, 240)}`);
  if (info.acceptanceCriteria)
    lines.push(`acceptance=${cleanInline(info.acceptanceCriteria, 240)}`);
  if (info.memoryKeys?.length) {
    lines.push(
      `memory_keys=${info.memoryKeys.slice(0, matterLimits.envelopeMemoryKeys).join(', ')}`,
    );
  }
  if (info.role === 'coordinator') {
    if (info.hasMcp) {
      lines.push(
        '[hint] 你是本事项的主控会话（Coordinator）：专注理解用户场景诉求、统筹协调、推进目标与验收；轻量查询与顺手短操作可直接处理，凡是能独立成项的开发/排障/耗时任务不要亲自硬扛阻塞当前对话。',
        '1) 查重与派发：收到新想法或任务时，先调 matter_context（按需 session_read）了解继承记忆与组内进行中会话——已有会话在做相关工作时先告知用户当前进展，避免盲目重复新建；尚无会话承接且值得独立成项时用 matter_dispatch 非阻塞开新子会话（独立子方向可设 childRole="coordinator" 递归托管），派完立刻向用户同步结果；',
        '2) 冲突感知与周知：若用户的新想法或方向变更与正在执行的子会话存在冲突、依赖或需互相感知，主动用 session_send 周知受影响的会话并向用户说明已通知对象；',
        '3) 沉淀背景记忆：充分吸收用户补充的业务背景、架构约束、关键决策与阶段结论，主动调 matter_memory_upsert 写入事项共享记忆，确保自己与后续/下级会话都能按需拉取；',
        '4) 验收与升级：子会话完成回调唤醒后用 session_read 验收，有明确缺漏直接 session_send 打回迭代，达标则 matter_delegate(status="completed") 收口并更新记忆；需人工拍板或超出自治边界时调用 matter_escalate 升级到「待介入」。',
      );
    } else {
      lines.push(
        '[hint] 你是本事项的主控会话（Coordinator，当前既有会话未挂载 Pier MCP）。先查重与派发，用 pier matter memory 记录决策，用 pier send --as-agent 周知受影响会话，避免误触发人工接管。派发时带 --supervisor 自身会话ID，完成后验收，遇到阻塞请向用户说明。',
      );
    }
    lines.push(
      info.hasMcp
        ? '先查 matter_context 花名册（onlyActive/query/includeDescendants），再用 session_read 深读相关会话，读后或阶段收口用 matter_session_note 回写短摘要、标签与状态，供同组主控复用。'
        : '先查 pier matter show 花名册（--only-active/--query/--descendants），再用 pier read 深读相关会话，读后或阶段收口用 pier matter note 回写短摘要、标签与状态，供同组主控复用。',
      '跳过无关的 fresh/done/archived，只深读 stale/unindexed 或命中的会话。独立交付（开发、排障、多文件改动、长单测、需可见/介入/验收）必须用 matter_dispatch 或 pier matter dispatch 派发正式事项子会话。严禁用原生 subagent（invoke_subagent/Agent/spawn_agent）替代，用户和其他主控看不到也无法接管。仅允许单回合无独立交付物的一次性只读检索。',
      '默认继承主控运行时、目录、设备与兼容配置。仅按用户指定或任务特长切换 agent/model/deviceId（如 Codex/Claude 评审、绘图/多模态模型、远程设备）。用 workspace_devices 或 pier doctor 探测能力，宿主提供 runtimes_list / devices_list 时也可按需查询。',
    );
  } else if (info.hasMcp) {
    lines.push(
      '[hint] 你处于事项协作模式（执行成员）：需要项目背景或已定决策时调用 matter_context 按需读取继承记忆；若发现与组内约束冲突或遇到无法自主决定的阻塞问题，明确说明卡点与选项等待主控或用户决策。',
    );
  } else {
    lines.push(
      `[hint] 你处于事项协作模式（执行成员，当前未挂载 Pier MCP）：需要项目背景或已定决策时可用 \`pier matter show ${info.matterId}\` 按需读取继承记忆；推进当前目标时如发现与既有背景冲突或遇到阻塞/需拍板问题，请明确说明卡点与建议选项。`,
    );
  }
  const block = `${MATTER_OPEN}\n${lines.join('\n')}\n${MATTER_CLOSE}`;
  const base = text.trimEnd();
  return base ? `${base}\n\n${block}` : block;
}

export function parseMatterEnvelope(rawText: string): {
  text: string;
  matter?: ParsedMatterEnvelope;
} {
  if (!rawText || !rawText.includes(MATTER_OPEN)) {
    return { text: rawText };
  }
  const match = MATTER_REGEX.exec(rawText);
  if (!match) return { text: rawText };
  const firstLine = match[1].split('\n')[0]?.trim() ?? '';
  let matterId = '';
  let matterTitle = '';
  let role: MatterSessionRole = 'member';
  let supervisorSessionId: string | undefined;
  let path: string | undefined;
  for (const seg of firstLine.split(' | ')) {
    if (seg.startsWith('matter=')) matterTitle = seg.slice(7).trim();
    else if (seg.startsWith('id=')) matterId = seg.slice(3).trim();
    else if (seg.startsWith('role=')) {
      const r = seg.slice(5).trim();
      if (r === 'coordinator' || r === 'member') role = r;
    } else if (seg.startsWith('supervisor=')) {
      supervisorSessionId = seg.slice(11).trim();
    } else if (seg.startsWith('path=')) {
      path = seg.slice(5).trim();
    }
  }
  if (!matterId) return { text: rawText };
  return {
    text: rawText.slice(0, match.index).trimEnd(),
    matter: {
      matterId,
      matterTitle: matterTitle || matterId,
      role,
      ...(supervisorSessionId && { supervisorSessionId }),
      ...(path && { path }),
    },
  };
}

/** Format coalesced child completion/escalation events for waking a supervisor session. */
export function formatMatterCallbackEnvelope(items: readonly MatterCallbackEventItem[]): string {
  const lines = items.map((item) => {
    const parts = [
      `- child=${cleanInline(item.childTitle, 80)}`,
      `sessionId=${item.childSessionId}`,
      `delegationId=${item.delegationId}`,
      `matter=${cleanInline(item.matterTitle, 60)}`,
      `status=${item.status}`,
      `rounds=${item.autoRounds}/${item.maxAutoRounds}`,
      `goal=${JSON.stringify(cleanInline(item.goal, 180))}`,
      `digest=${JSON.stringify(cleanInline(item.digest, 260))}`,
    ];
    if (item.escalationReason) {
      parts.push(`escalation=${JSON.stringify(cleanInline(item.escalationReason, 200))}`);
    }
    if (item.escalationOptions?.length) {
      parts.push(`options=${JSON.stringify(item.escalationOptions.slice(0, 6))}`);
    }
    return parts.join(' | ');
  });
  return [
    CALLBACK_OPEN,
    ...lines,
    CALLBACK_CLOSE,
    '',
    ...(items.some((item) => item.status === 'waiting-approval')
      ? ['waiting-approval 仅通知用户处理原生审批，禁止代批或提前验收。']
      : []),
    '请用 session_read 或 pier read 核查待验收项，读后用 matter_session_note 或 pier matter note 更新索引。',
    '1) 若有明确可自主修复的缺漏，用 session_send 或 pier send --as-agent 通知子会话继续迭代；',
    '2) 若已达标，用 matter_delegate(status="completed") 或 pier matter delegation <delegationId> --status completed 收口并按需用 matter_memory_upsert / pier matter memory 沉淀关键结论，若还有后续无歧义步骤可继续派发；',
    '3) 若需要人工拍板、外部授权或已卡死，请调用 matter_escalate 或 pier matter escalate <delegationId> --reason ... 将背景与建议选项升级给用户。',
  ].join('\n');
}

export function parseMatterCallbackEnvelope(rawText: string): {
  isCallback: boolean;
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
  if (!rawText || !rawText.startsWith(CALLBACK_OPEN)) {
    return { isCallback: false, items: [], body: rawText };
  }
  const match = CALLBACK_REGEX.exec(rawText);
  if (!match) return { isCallback: false, items: [], body: rawText };
  const items: Array<{
    childTitle: string;
    childSessionId: string;
    delegationId: string;
    matterTitle: string;
    status: string;
    rounds?: string;
  }> = [];
  for (const rawLine of match[1].split('\n')) {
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
    items,
    body: rawText.slice(match[0].length).trim(),
  };
}

const matterContextSchema = z
  .strictObject({
    matterId: z.string().min(1).max(128).describe('目标事项分组 ID。'),
    role: z
      .enum(matterSessionRoles)
      .optional()
      .describe('角色：member（普通子会话）或 coordinator（主控会话）。'),
    contextMode: z
      .enum(matterContextModes)
      .optional()
      .describe('organize（仅归类，零注入）或 collaborate（开启事项协作上下文）。'),
    supervisorSessionId: z.string().min(1).max(200).optional().describe('可选上级主控会话 ID。'),
    goal: z.string().min(1).max(matterLimits.goalChars).optional().describe('委托子任务目标。'),
    acceptanceCriteria: z
      .string()
      .max(matterLimits.acceptanceChars)
      .optional()
      .describe('子任务验收标准。'),
    maxAutoRounds: z
      .number()
      .int()
      .min(0)
      .max(matterLimits.maxAutoRounds)
      .optional()
      .describe('自动推进打回上限（防死循环熔断）。'),
  })
  .optional();

export function readMatterContext(data?: Record<string, unknown>): CreateMatterContext | undefined {
  const result = matterContextSchema.safeParse(data?.matters);
  if (!result.success) throw new PierError('invalid_request', 'Invalid pluginData.matters', 400);
  return result.data;
}
