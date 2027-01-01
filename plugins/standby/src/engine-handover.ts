import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import {
  extractLastFailedUserText,
  nativeProviderId,
  PierError,
  type Detail,
  type ReplySettings,
} from '@ai-pier/core';
import type {
  PierPluginServerHost,
  SessionSuccessionCandidate,
  SessionSuccessionTargetOverride,
} from '@ai-pier/core/plugin';
import { readSessionConfigSafe, readTopologySnapshot } from './engine-context.ts';
import { normalizeProviderId, type StandbyDuty, type StandbyTargetKind } from './model.ts';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 1_500;
const EXCERPT_LIMIT = 1_000;

export interface StandbyHandoverTarget {
  agent: string;
  provider: string;
  model?: string;
  effort?: string;
}

export interface ClassifiedStandbyTarget {
  targetKind: StandbyTargetKind;
  /** Authoritative matter/group ID owned by this session as lead/captain (undefined for standalone or ordinary member). */
  matterId?: string;
  /** Authoritative group/matter affiliation from topology or succession candidate (includes non-lead members for trustDomain & consistency checks). */
  groupId?: string;
  /** Exact succession candidate matching `c.sessionId === sessionId`. */
  successionCandidate?: SessionSuccessionCandidate;
  /** True when a registered topology provider failed or degraded during classification. */
  topologyReadFailed?: boolean;
}

export interface StandbyHandoverInput {
  fromSessionId: string;
  matterId?: string;
  classification?: ClassifiedStandbyTarget;
  target: StandbyHandoverTarget;
  note: string;
  groupReason?: string;
  requestId?: string;
  request?: unknown;
}

export interface StandbyHandoverResult {
  toSessionId: string;
  targetKind: StandbyTargetKind;
  matterId?: string;
  groupId?: string;
  reusedMember?: boolean;
}

async function readGitBreakpointSummary(cwd: string): Promise<string | undefined> {
  if (!cwd) return undefined;
  try {
    const { stdout: statusOut } = await execFileAsync(
      'git',
      ['status', '--porcelain=v1', '--branch'],
      { cwd, timeout: GIT_TIMEOUT_MS, maxBuffer: 64 * 1024 },
    );
    const lines = statusOut
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean);
    if (lines.length === 0) return undefined;
    const branchLine = lines[0]?.startsWith('## ') ? lines[0].slice(3) : undefined;
    const dirtyFiles = lines.slice(branchLine ? 1 : 0).slice(0, 12);
    const parts: string[] = [];
    if (branchLine) parts.push(`分支：${branchLine}`);
    if (dirtyFiles.length > 0) parts.push(`未提交变更：${dirtyFiles.join('；')}`);
    return parts.length > 0 ? `工作区 Git 断点：${parts.join(' | ')}` : undefined;
  } catch {
    return undefined;
  }
}

function buildStandaloneHandoffPrompt(detail: Detail, note: string, gitSummary?: string): string {
  const title = detail.session.title?.trim();
  const latestAssistant = [...detail.messages]
    .reverse()
    .find((m) => m.role === 'assistant' && m.text.trim());
  const excerpt = latestAssistant?.text.replace(/\s+/g, ' ').trim().slice(0, EXCERPT_LIMIT);
  const lastFailedUserText = extractLastFailedUserText(detail.messages, detail.turns);
  const lines = [
    `【自动顶班接力】${note}`,
    `源会话：${detail.session.id}${title ? `《${title}》` : ''}，请沿用既有目标与约束继续推进，不要重复已完成的工作。`,
    excerpt ? `最近进展摘要：${excerpt}` : undefined,
    gitSummary,
    lastFailedUserText ? `请直接接续回复用户刚才未完成的请求：\n${lastFailedUserText}` : undefined,
  ].filter((line): line is string => Boolean(line));
  return lines.join('\n\n');
}

export async function classifyTarget(
  host: PierPluginServerHost,
  sessionId: string,
  explicitMatterId?: string,
): Promise<ClassifiedStandbyTarget> {
  const [candidates, topoSnapshot] = await Promise.all([
    host.listSuccessionCandidates?.().catch(() => [] as readonly SessionSuccessionCandidate[]) ??
      Promise.resolve([] as readonly SessionSuccessionCandidate[]),
    readTopologySnapshot(host),
  ]);
  const topology = topoSnapshot.items;

  if (topoSnapshot.failed && explicitMatterId) {
    throw new PierError(
      'standby_topology_unavailable',
      '无法读取会话拓扑以核验事项归属与安全域，已拒绝本次切换。',
      503,
    );
  }

  // Exact match by sessionId ONLY — never fall back to another session via explicitMatterId.
  const matchedCandidate = candidates.find((c) => c.sessionId === sessionId);
  const topo = topology?.get(sessionId);
  const isMatterLead = Boolean(topo?.groupId && topo.role === 'lead' && !topo.isManagedChild);
  const authoritativeGroupId = topo?.groupId ?? matchedCandidate?.groupId;

  if (explicitMatterId && authoritativeGroupId !== explicitMatterId) {
    throw new PierError(
      'standby_target_mismatch',
      `指定的会话 ${sessionId} 与事项 ${explicitMatterId} 的权威所属不一致。`,
      409,
    );
  }

  if (isMatterLead && topo?.groupId) {
    const exactMatterCandidate =
      matchedCandidate && matchedCandidate.groupId === topo.groupId ? matchedCandidate : undefined;
    return {
      targetKind: 'matter_lead',
      matterId: topo.groupId,
      groupId: topo.groupId,
      ...(exactMatterCandidate && { successionCandidate: exactMatterCandidate }),
      ...(topoSnapshot.failed && { topologyReadFailed: true }),
    };
  }

  // Ordinary members and managed children belong to a group for trustDomain checks
  // but must NEVER be classified as matter_lead or hijack lead succession.
  if (topo?.groupId) {
    return {
      targetKind: 'session',
      groupId: topo.groupId,
      ...(topoSnapshot.failed && { topologyReadFailed: true }),
    };
  }

  if (matchedCandidate) {
    return {
      targetKind: 'captain',
      matterId: matchedCandidate.groupId,
      groupId: matchedCandidate.groupId,
      successionCandidate: matchedCandidate,
      ...(topoSnapshot.failed && { topologyReadFailed: true }),
    };
  }

  return {
    targetKind: 'session',
    ...(topoSnapshot.failed && { topologyReadFailed: true }),
  };
}

function buildTargetOverride(target: StandbyHandoverTarget): SessionSuccessionTargetOverride {
  const provider = normalizeProviderId(target.provider);
  return {
    agent: target.agent,
    provider,
    ...(target.model && { model: target.model }),
    ...(target.effort && { effort: target.effort }),
  };
}

function buildStandaloneReplySettings(
  target: StandbyHandoverTarget,
  inheritedPermissionMode?: string,
): ReplySettings | undefined {
  const provider = normalizeProviderId(target.provider);
  const settings: ReplySettings = {
    ...(provider !== nativeProviderId && { provider }),
    ...(target.model && { model: target.model }),
    ...(target.effort && { effort: target.effort }),
    ...(inheritedPermissionMode && { permissionMode: inheritedPermissionMode }),
  };
  return Object.keys(settings).length > 0 ? settings : undefined;
}

async function tryReuseSessionGroupMember(
  host: PierPluginServerHost,
  fromSessionId: string,
  target: StandbyHandoverTarget,
  requestId: string,
): Promise<{ toSessionId: string; groupId: string } | undefined> {
  if (!host.sessionGroups) return undefined;
  const group = await host.sessionGroups.getBySessionId(fromSessionId);
  if (!group || group.memberSessionIds.length < 2) return undefined;
  const targetProvider = normalizeProviderId(target.provider);
  const targetModel = target.model?.trim();

  for (const memberId of group.memberSessionIds) {
    if (memberId === fromSessionId) continue;
    const cfg = await readSessionConfigSafe(host, memberId);
    if (!cfg) continue;
    if (cfg.session.agent !== target.agent) continue;
    if (normalizeProviderId(cfg.provider ?? cfg.session.provider) !== targetProvider) continue;
    if (targetModel && cfg.replySelection?.model && cfg.replySelection.model !== targetModel) {
      continue;
    }
    if (targetModel && !cfg.replySelection?.model) continue;
    await host.sessionGroups.switchActive(group.groupId, memberId, {
      expectedRevision: group.revision,
      reason: 'standby_switch',
      requestId,
    });
    return { toSessionId: memberId, groupId: group.groupId };
  }
  return undefined;
}

export async function ensureSessionsInSameGroup(
  host: PierPluginServerHost,
  fromSessionId: string,
  toSessionId: string,
  reason: string,
): Promise<string | undefined> {
  if (!host.sessionGroups || !fromSessionId || !toSessionId || fromSessionId === toSessionId) {
    return undefined;
  }
  try {
    const existingGroup =
      (await host.sessionGroups.getBySessionId(fromSessionId)) ??
      (await host.sessionGroups.getBySessionId(toSessionId));
    if (
      existingGroup &&
      existingGroup.memberSessionIds.includes(fromSessionId) &&
      existingGroup.memberSessionIds.includes(toSessionId) &&
      existingGroup.activeSessionId === toSessionId
    ) {
      return existingGroup.groupId;
    }
    const members = existingGroup
      ? [
          ...existingGroup.memberSessionIds,
          ...(existingGroup.memberSessionIds.includes(fromSessionId) ? [] : [fromSessionId]),
          ...(existingGroup.memberSessionIds.includes(toSessionId) ? [] : [toSessionId]),
        ]
      : [fromSessionId, toSessionId];
    const group = await host.sessionGroups.createOrJoin({
      ...(existingGroup ? { groupId: existingGroup.groupId } : {}),
      activeSessionId: existingGroup ? existingGroup.activeSessionId : fromSessionId,
      memberSessionIds: members,
      activateSessionId: toSessionId,
      reason,
    });
    return group.groupId;
  } catch (err) {
    host.log('warn', 'pier.standby.session_group_join_failed', {
      fromSessionId,
      toSessionId,
      code: err instanceof PierError ? err.code : 'session_group_join_failed',
    });
    return undefined;
  }
}

export async function tryReturnViaSessionGroup(
  host: PierPluginServerHost,
  duty: StandbyDuty,
  requestId: string,
): Promise<{ toSessionId: string; groupId: string } | undefined> {
  if (duty.targetKind !== 'session') return undefined;
  if (!host.sessionGroups) return undefined;
  const group =
    (duty.groupId ? await host.sessionGroups.getByGroupId(duty.groupId) : undefined) ??
    (await host.sessionGroups.getBySessionId(duty.standbySessionId)) ??
    (await host.sessionGroups.getBySessionId(duty.originSessionId));
  if (!group || !group.memberSessionIds.includes(duty.originSessionId)) {
    return undefined;
  }
  try {
    await host.readSession(duty.originSessionId, 1);
  } catch (err) {
    host.log('debug', 'pier.standby.return_origin_unreadable', {
      sessionId: duty.originSessionId,
      code: err instanceof PierError ? err.code : 'read_session_failed',
    });
    return undefined;
  }
  if (group.activeSessionId !== duty.originSessionId) {
    await host.sessionGroups.switchActive(group.groupId, duty.originSessionId, {
      expectedRevision: group.revision,
      reason: 'standby_return',
      requestId,
    });
  }
  return { toSessionId: duty.originSessionId, groupId: group.groupId };
}

export async function executeStandbyHandover(
  host: PierPluginServerHost,
  input: StandbyHandoverInput,
): Promise<StandbyHandoverResult> {
  const requestId = input.requestId ?? randomUUID();
  const groupReason = input.groupReason ?? 'standby_switch';
  const classification =
    input.classification ?? (await classifyTarget(host, input.fromSessionId, input.matterId));

  // Hard rule (P1-2): Only standalone sessions without a succession adapter may reuse
  // dormant session-group members directly. Captain / Matter-lead targets must ALWAYS
  // commit through their authoritative SessionSuccessionAdapter so generation/lead
  // state machines are never bypassed.
  if (classification.targetKind === 'session' && !classification.successionCandidate) {
    const reused = await tryReuseSessionGroupMember(
      host,
      input.fromSessionId,
      input.target,
      requestId,
    );
    if (reused) {
      return {
        toSessionId: reused.toSessionId,
        groupId: reused.groupId,
        reusedMember: true,
        targetKind: classification.targetKind,
        ...(classification.matterId && { matterId: classification.matterId }),
      };
    }
  }

  if (classification.targetKind !== 'session') {
    if (!host.executeSessionSuccession) {
      throw new PierError(
        'succession_adapter_unavailable',
        `目标会话属于 ${classification.targetKind}，但接班适配器不可用，已拒绝降级创建普通会话。`,
        503,
      );
    }
    if (
      !classification.successionCandidate ||
      classification.successionCandidate.sessionId !== input.fromSessionId
    ) {
      throw new PierError(
        'succession_candidate_not_found',
        `未找到会话 ${input.fromSessionId} 对应的权威接班候选人，已拒绝降级创建普通会话。`,
        409,
      );
    }
    const result = await host.executeSessionSuccession({
      fromSessionId: input.fromSessionId,
      groupId: classification.successionCandidate.groupId,
      reason: 'escape',
      requestId,
      distillBeforeCutover: false,
      note: input.note,
      targetOverride: buildTargetOverride(input.target),
      ...(input.request !== undefined && { request: input.request }),
    });
    const groupId = await ensureSessionsInSameGroup(
      host,
      input.fromSessionId,
      result.toSessionId,
      groupReason,
    );
    return {
      toSessionId: result.toSessionId,
      targetKind: classification.targetKind,
      matterId: result.groupId || classification.matterId,
      ...(groupId && { groupId }),
    };
  }

  const [config, detail] = await Promise.all([
    host.readSessionConfiguration(input.fromSessionId),
    host.readSession(input.fromSessionId, 2),
  ]);
  const cwd = config.session.cwd;
  const deviceId = config.session.device?.id;
  const gitSummary = deviceId ? undefined : await readGitBreakpointSummary(cwd);
  const promptText = buildStandaloneHandoffPrompt(detail, input.note, gitSummary);
  const settings = buildStandaloneReplySettings(
    input.target,
    config.replySelection?.permissionMode,
  );
  const caps = await host.creationCapabilities(input.target.agent, deviceId);
  const pierMcp = caps.pierMcp ? config.session.pierMcp : undefined;

  const receipt = await host.createSession({
    ...(deviceId && { deviceId }),
    agent: input.target.agent,
    cwd,
    text: promptText,
    requestId,
    ...(pierMcp && { pierMcp }),
    ...(settings && { settings }),
    callerSessionId: input.fromSessionId,
    ...(input.request !== undefined && { request: input.request }),
  });
  const toSessionId = receipt.sessionId ?? host.readCreatedSessionId?.(requestId);
  if (!toSessionId) {
    throw new PierError('standby_handover_failed', '创建顶班会话失败，未返回有效会话 ID。', 502);
  }
  const groupId = await ensureSessionsInSameGroup(
    host,
    input.fromSessionId,
    toSessionId,
    groupReason,
  );
  return {
    toSessionId,
    targetKind: classification.targetKind,
    ...(classification.matterId && { matterId: classification.matterId }),
    ...(groupId && { groupId }),
  };
}
