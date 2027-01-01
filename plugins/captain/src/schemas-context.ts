import { z } from 'zod';
import type { Activity, Detail, Message } from '@ai-pier/core';
import type { SessionTopologyInfo } from '@ai-pier/core/plugin';
import { sanitizeProjectionText } from './redaction.ts';

export const CAPTAIN_SESSION_TAIL_DEFAULT_TURNS = 3;
export const CAPTAIN_SESSION_TAIL_MAX_TURNS = 10;
const MEMORY_PREVIEW_MAX_CHARS = 160;

export const captainMatterMemoriesListInputSchema = z.strictObject({
  matterId: z.string().trim().min(1).max(128),
  includeInherited: z.boolean().default(true),
});

export const captainMatterMemoryGetInputSchema = z.strictObject({
  matterId: z.string().trim().min(1).max(128),
  key: z.string().trim().min(1).max(128),
  includeInherited: z.boolean().default(true),
});

export const captainDelegationGetInputSchema = z.strictObject({
  delegationId: z.string().trim().min(1).max(128),
});

export const captainSessionTailInputSchema = z.strictObject({
  sessionId: z.string().trim().min(1).max(200),
  turns: z
    .number()
    .int()
    .min(1)
    .max(CAPTAIN_SESSION_TAIL_MAX_TURNS)
    .default(CAPTAIN_SESSION_TAIL_DEFAULT_TURNS),
});

export type CaptainMatterMemoriesListInput = z.infer<typeof captainMatterMemoriesListInputSchema>;
export type CaptainMatterMemoryGetInput = z.infer<typeof captainMatterMemoryGetInputSchema>;
export type CaptainDelegationGetInput = z.infer<typeof captainDelegationGetInputSchema>;
export type CaptainSessionTailInput = z.infer<typeof captainSessionTailInputSchema>;

export type CaptainMemoryEntryScope = 'own' | 'inherited' | 'global';

export interface CaptainMatterMemoryCatalogItem {
  key: string;
  title: string | null;
  tags: string[];
  scope: CaptainMemoryEntryScope;
  sourceMatterId: string | null;
  sourceMatterTitle: string | null;
  inherited: boolean;
  updatedAt: string;
  updatedBy: string | null;
  bytes: number;
  chars: number;
  preview: string;
}

export interface CaptainMatterMemoriesListResponse {
  matterId: string;
  matterTitle: string;
  includeInherited: boolean;
  total: number;
  items: CaptainMatterMemoryCatalogItem[];
}

export interface CaptainMatterMemoryDetail {
  matterId: string;
  matterTitle: string;
  key: string;
  title: string | null;
  content: string;
  tags: string[];
  scope: CaptainMemoryEntryScope;
  sourceMatterId: string | null;
  sourceMatterTitle: string | null;
  inherited: boolean;
  updatedAt: string;
  updatedBy: string | null;
  bytes: number;
  chars: number;
}

export interface CaptainDelegationWorktreeView {
  managed: boolean;
  path?: string;
  branch?: string;
  repoRoot?: string;
  baseBranch?: string;
  baseCommit?: string;
}

export interface CaptainDelegationDoneWhenItem {
  id: string;
  text: string;
  status: string;
  evidence?: string;
  updatedAt?: string;
}

export interface CaptainDelegationReceiptView {
  outcome?: string;
  commitSha?: string;
  branch?: string;
  changedFilesCount?: number;
  testStatus?: string;
  testSummary?: string;
  findings?: { p0?: number; p1?: number; p2?: number };
  artifacts?: Array<{ path: string; note?: string }>;
  nextAction?: string;
}

export interface CaptainDelegationEscalationView {
  reason: string;
  options?: string[];
  raisedBy: string;
  raisedAt: string;
  escalationRevision?: number;
  resolvedAt?: string;
  resolution?: string;
  resolvedTarget?: 'child' | 'supervisor';
  resolvedOptionIndex?: number;
}

export interface CaptainDelegationDetailResponse {
  delegationId: string;
  matterId: string;
  matterTitle: string;
  goal: string;
  acceptanceCriteria: string | null;
  status: string;
  dispatchMode: string | null;
  rounds: {
    autoRounds: number;
    maxAutoRounds: number;
  };
  doneWhen: CaptainDelegationDoneWhenItem[];
  childSessionId: string;
  supervisorSessionId: string;
  worktree: CaptainDelegationWorktreeView | null;
  receipt: CaptainDelegationReceiptView | null;
  digest: string | null;
  latestChildConclusion: string | null;
  escalation: CaptainDelegationEscalationView | null;
  lastChildActivity: Activity['state'] | null;
  pendingCallback: boolean;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface CaptainSessionTailTurn {
  turnId: string;
  status: string;
  startedAt: string | null;
  completedAt: string | null;
  userText: string | null;
  assistantText: string | null;
}

export interface CaptainSessionTailResponse {
  sessionId: string;
  title: string;
  agent: string;
  matterId: string | null;
  matterTitle: string | null;
  activityState: Activity['state'];
  updatedAt: string;
  requestedTurns: number;
  returnedTurns: number;
  strippedMessageCount: number;
  hasMoreHistory: boolean;
  turns: CaptainSessionTailTurn[];
}

const CLOSED_THINK_XML_RE =
  /<(?:think|thinking|thought|reasoning|antThinking|reflection|scratchpad|inner_monologue|思考|思考过程|推理|推理过程|内心独白)(?=[\s/>])[^>]*>[\s\S]*?<\/(?:think|thinking|thought|reasoning|antThinking|reflection|scratchpad|inner_monologue|思考|思考过程|推理|推理过程|内心独白)\s*>/gi;
const UNCLOSED_THINK_XML_RE =
  /<(?:think|thinking|thought|reasoning|antThinking|reflection|scratchpad|inner_monologue|思考|思考过程|推理|推理过程|内心独白)(?=[\s/>])[^>]*>[\s\S]*$/i;
const CN_BRACKET_THINK_CLOSED_RE =
  /【(?:思考|思考过程|推理|推理过程|内部思考|内心独白)】[\s\S]*?【\/(?:思考|思考过程|推理|推理过程|内部思考|内心独白)】/g;
const CN_BRACKET_THINK_LINE_RE =
  /(?:^|\n)【(?:思考|思考过程|推理|推理过程|内部思考|内心独白)】[^\n]*(?:\n(?![#\-\d*•【])[^\n]*)*/g;
const FENCED_THINK_RE =
  /```(?:think|thinking|thought|reasoning|思考|思考过程|推理)(?=[\s\n])[^\n]*\n[\s\S]*?```/gi;
const INLINE_TOOL_NOISE_RE =
  /<(?:tool_result|tool_output|tool_use|function_call|function_output)(?=[\s/>])[^>]*>[\s\S]*?<\/(?:tool_result|tool_output|tool_use|function_call|function_output)\s*>/gi;
const REASONING_MSG_ID_RE = /\/(?:reasoning|thinking|thought)$/i;
const HIDDEN_NATIVE_TYPES = new Set([
  'reasoning',
  'thinking',
  'thought',
  'tool_call',
  'tool_result',
  'function_call',
  'function_call_output',
]);

/**
 * Strips English/Chinese thinking/reasoning drafts and inline tool XML blocks
 * while NEVER truncating the remaining human-readable visible text.
 */
export function stripThinkingAndToolNoise(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/\r\n/g, '\n')
    .replace(CLOSED_THINK_XML_RE, '')
    .replace(UNCLOSED_THINK_XML_RE, '')
    .replace(CN_BRACKET_THINK_CLOSED_RE, '')
    .replace(CN_BRACKET_THINK_LINE_RE, '')
    .replace(FENCED_THINK_RE, '')
    .replace(INLINE_TOOL_NOISE_RE, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function buildMemoryPreview(content: string): string {
  const firstNonEmptyLine =
    content
      .replace(/\r\n/g, '\n')
      .split('\n')
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? '';
  return sanitizeProjectionText(firstNonEmptyLine, MEMORY_PREVIEW_MAX_CHARS, '');
}

export function normalizeMemoryTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const tags: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed) tags.push(trimmed);
  }
  return [...new Set(tags)];
}

function isHiddenSessionMessage(msg: Message): boolean {
  if (msg.role !== 'user' && msg.role !== 'assistant') return true;
  if (msg.provisional) return true;
  if (msg.presentation) return true;
  if (msg.role === 'assistant' && msg.phase === 'commentary') return true;
  if (typeof msg.id === 'string' && REASONING_MSG_ID_RE.test(msg.id)) return true;
  if (typeof msg.nativeType === 'string' && HIDDEN_NATIVE_TYPES.has(msg.nativeType.toLowerCase())) {
    return true;
  }
  return false;
}

export function extractLatestVisibleAssistantConclusion(detail: Detail): string | null {
  const messages = detail.messages ?? [];
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || msg.role !== 'assistant' || isHiddenSessionMessage(msg)) continue;
    const cleaned = stripThinkingAndToolNoise(msg.text);
    if (cleaned) return cleaned;
  }
  return null;
}

function appendTurnText(
  bucket: {
    userParts: string[];
    assistantParts: string[];
    firstAt: string | null;
    lastAt: string | null;
  },
  role: 'user' | 'assistant',
  cleanedText: string,
  at?: string,
): void {
  if (role === 'user') bucket.userParts.push(cleanedText);
  else bucket.assistantParts.push(cleanedText);
  if (at) {
    bucket.firstAt ??= at;
    bucket.lastAt = at;
  }
}

export function extractVisibleSessionTail(
  detail: Detail,
  topo: SessionTopologyInfo | undefined,
  requestedTurns: number,
): CaptainSessionTailResponse {
  const allMessages = detail.messages ?? [];
  const allTurns = detail.turns ?? [];
  let strippedMessageCount = 0;

  interface MutableTurnBucket {
    turnId: string;
    status: string;
    startedAt: string | null;
    completedAt: string | null;
    userParts: string[];
    assistantParts: string[];
    firstAt: string | null;
    lastAt: string | null;
  }

  let selectedBuckets: MutableTurnBucket[];

  if (allTurns.length > 0) {
    const slicedTurns = allTurns.slice(-requestedTurns);
    const byId = new Map<string, MutableTurnBucket>();
    selectedBuckets = slicedTurns.map((turn) => {
      const bucket: MutableTurnBucket = {
        turnId: turn.id,
        status: turn.status,
        startedAt: turn.startedAt ?? null,
        completedAt: turn.completedAt ?? null,
        userParts: [],
        assistantParts: [],
        firstAt: null,
        lastAt: null,
      };
      byId.set(turn.id, bucket);
      return bucket;
    });

    for (const msg of allMessages) {
      if (!msg.turnId || !byId.has(msg.turnId)) continue;
      if (isHiddenSessionMessage(msg)) {
        strippedMessageCount += 1;
        continue;
      }
      const cleaned = stripThinkingAndToolNoise(msg.text);
      if (!cleaned) {
        strippedMessageCount += 1;
        continue;
      }
      const bucket = byId.get(msg.turnId)!;
      appendTurnText(bucket, msg.role as 'user' | 'assistant', cleaned, msg.completedAt ?? msg.at);
    }
  } else {
    const synthetic: MutableTurnBucket[] = [];
    let current: MutableTurnBucket | null = null;
    let seq = 0;
    for (const msg of allMessages) {
      if (isHiddenSessionMessage(msg)) {
        strippedMessageCount += 1;
        continue;
      }
      const cleaned = stripThinkingAndToolNoise(msg.text);
      if (!cleaned) {
        strippedMessageCount += 1;
        continue;
      }
      if (msg.role === 'user' || !current) {
        seq += 1;
        current = {
          turnId: msg.turnId ?? `turn-${seq}`,
          status: 'completed',
          startedAt: msg.at ?? null,
          completedAt: msg.completedAt ?? msg.at ?? null,
          userParts: [],
          assistantParts: [],
          firstAt: null,
          lastAt: null,
        };
        synthetic.push(current);
      }
      appendTurnText(current, msg.role as 'user' | 'assistant', cleaned, msg.completedAt ?? msg.at);
    }
    selectedBuckets = synthetic.slice(-requestedTurns);
  }

  const turns: CaptainSessionTailTurn[] = selectedBuckets.map((b) => ({
    turnId: b.turnId,
    status: b.status,
    startedAt: b.startedAt ?? b.firstAt,
    completedAt: b.completedAt ?? b.lastAt,
    userText: b.userParts.length ? b.userParts.join('\n\n') : null,
    assistantText: b.assistantParts.length ? b.assistantParts.join('\n\n') : null,
  }));

  return {
    sessionId: detail.session.id,
    title: sanitizeProjectionText(
      detail.session.customTitle ?? detail.session.title,
      160,
      detail.session.id,
    ),
    agent: detail.session.agent,
    matterId: topo?.groupId ?? null,
    matterTitle: topo?.groupTitle
      ? sanitizeProjectionText(topo.groupTitle, 120, topo.groupId ?? '')
      : null,
    activityState: detail.session.activity.state,
    updatedAt: detail.session.updatedAt,
    requestedTurns,
    returnedTurns: turns.length,
    strippedMessageCount,
    hasMoreHistory: Boolean(detail.history?.before) || allTurns.length > turns.length,
    turns,
  };
}

export function sanitizeDelegationReceipt(
  raw: CaptainDelegationReceiptView | null | undefined,
): CaptainDelegationReceiptView | null {
  if (!raw || typeof raw !== 'object') return null;
  const cleanedTestSummary = raw.testSummary
    ? stripThinkingAndToolNoise(raw.testSummary) || undefined
    : undefined;
  const cleanedNextAction = raw.nextAction
    ? stripThinkingAndToolNoise(raw.nextAction) || undefined
    : undefined;
  const cleanedArtifacts = raw.artifacts?.map((a) => ({
    path: a.path,
    ...(a.note && { note: stripThinkingAndToolNoise(a.note) || a.note }),
  }));
  const result: CaptainDelegationReceiptView = {
    ...(raw.outcome && { outcome: raw.outcome }),
    ...(raw.commitSha && { commitSha: raw.commitSha }),
    ...(raw.branch && { branch: raw.branch }),
    ...(raw.changedFilesCount !== undefined && { changedFilesCount: raw.changedFilesCount }),
    ...(raw.testStatus && { testStatus: raw.testStatus }),
    ...(cleanedTestSummary && { testSummary: cleanedTestSummary }),
    ...(raw.findings && { findings: { ...raw.findings } }),
    ...(cleanedArtifacts?.length && { artifacts: cleanedArtifacts }),
    ...(cleanedNextAction && { nextAction: cleanedNextAction }),
  };
  return Object.keys(result).length > 0 ? result : null;
}

export function sanitizeDelegationEscalation(
  raw: CaptainDelegationEscalationView | null | undefined,
): CaptainDelegationEscalationView | null {
  if (!raw || typeof raw !== 'object') return null;
  const cleanedReason = stripThinkingAndToolNoise(raw.reason);
  const cleanedResolution = raw.resolution
    ? stripThinkingAndToolNoise(raw.resolution) || undefined
    : undefined;
  return {
    reason: cleanedReason || raw.reason,
    ...(raw.options?.length && {
      options: raw.options.map((opt) => stripThinkingAndToolNoise(opt) || opt),
    }),
    raisedBy: raw.raisedBy,
    raisedAt: raw.raisedAt,
    ...(raw.escalationRevision !== undefined && { escalationRevision: raw.escalationRevision }),
    ...(raw.resolvedAt && { resolvedAt: raw.resolvedAt }),
    ...(cleanedResolution && { resolution: cleanedResolution }),
    ...(raw.resolvedTarget && { resolvedTarget: raw.resolvedTarget }),
    ...(raw.resolvedOptionIndex !== undefined && { resolvedOptionIndex: raw.resolvedOptionIndex }),
  };
}
