import { PierError } from '@ai-pier/core';
import type { MemoryBudgetSummary } from './memory-budget.ts';
import {
  matterLimits,
  matterMemoryKeyPattern,
  type MatterContextMode,
  type MatterSessionRole,
  type MatterSessionWorkState,
} from './model.ts';

export const globalMemoryAudiences = ['coordinators', 'collaborators'] as const;
export type GlobalMemoryAudience = (typeof globalMemoryAudiences)[number];

export const globalMemoryLimits = {
  keyChars: 64,
  titleChars: matterLimits.memoryTitleChars,
  summaryChars: 300,
  contentChars: matterLimits.memoryContentChars,
  updatedByChars: 200,
  inlineDeltaBudgetChars: 500,
  maxInlineEntryContentChars: 240,
  maxDeltaEntries: 20,
} as const;

export interface GlobalMemoryEntry {
  id: string;
  key: string;
  title: string;
  summary: string;
  content: string;
  audience: GlobalMemoryAudience;
  revision: number;
  updatedBy?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

export interface UpsertGlobalMemoryInput {
  key: string;
  title: string;
  summary?: string;
  content: string;
  audience?: GlobalMemoryAudience;
  updatedBy?: string;
}

export interface ListGlobalMemoriesFilter {
  includeDeleted?: boolean;
  audience?: GlobalMemoryAudience;
}

export interface GlobalMemorySyncState {
  sessionId: string;
  seenRevision: number;
  lastRequestId?: string;
  lastPreviousRevision?: number;
  updatedAt: string;
}

export interface GlobalMemoryCoordinatorSyncStatus {
  sessionId: string;
  sessionTitle: string;
  matterId: string;
  matterTitle: string;
  role: MatterSessionRole;
  contextMode: MatterContextMode;
  workState: MatterSessionWorkState;
  seenRevision: number;
  latestRelevantRevision: number;
  pendingCount: number;
  synced: boolean;
  running: boolean;
  updatedAt?: string;
}

export interface GlobalMemoryWorkspaceView {
  latestRevision: number;
  entries: GlobalMemoryEntry[];
  syncStatuses: GlobalMemoryCoordinatorSyncStatus[];
  budget?: MemoryBudgetSummary;
}

export interface ParsedGlobalMemoryUpdatesEnvelope {
  revision: number;
  count: number;
  keys: string[];
  mode: 'inline' | 'pointer';
}

const GLOBAL_UPDATES_OPEN = '<pier-global-memory-updates>';
const GLOBAL_UPDATES_CLOSE = '</pier-global-memory-updates>';
const GLOBAL_UPDATES_REGEX =
  /\n*<pier-global-memory-updates>\n([\s\S]*?)\n<\/pier-global-memory-updates>\s*$/;

function cleanInline(value: string, maxChars: number): string {
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length > maxChars ? `${flat.slice(0, maxChars - 1)}…` : flat;
}

export function cleanGlobalMemoryKey(raw: string): string {
  const key = raw.trim().toLowerCase();
  if (!matterMemoryKeyPattern.test(key)) {
    throw new PierError(
      'invalid_request',
      '全局记忆键须为小写字母、数字或 . _ -（最多 64 字符）。',
      400,
    );
  }
  return key;
}

export function cleanGlobalMemoryAudience(
  value: string | undefined,
  fallback: GlobalMemoryAudience = 'coordinators',
): GlobalMemoryAudience {
  if (value === undefined) return fallback;
  if ((globalMemoryAudiences as readonly string[]).includes(value)) {
    return value as GlobalMemoryAudience;
  }
  throw new PierError(
    'invalid_request',
    `全局记忆受众（audience）必须是 ${globalMemoryAudiences.join(' 或 ')}。`,
    400,
  );
}

export function deriveGlobalMemorySummary(summary: string | undefined, content: string): string {
  const explicit = (summary ?? '').replace(/\s+/g, ' ').trim();
  if (explicit) {
    if (explicit.length > globalMemoryLimits.summaryChars) {
      throw new PierError(
        'invalid_request',
        `全局记忆摘要长度不能超过 ${globalMemoryLimits.summaryChars} 字。`,
        400,
      );
    }
    return explicit;
  }
  const firstMeaningfulLine =
    content
      .split(/\r?\n/)
      .map((line) =>
        line
          .replace(/^#+\s*/, '')
          .replace(/^[-*]\s+/, '')
          .trim(),
      )
      .find(Boolean) ?? content;
  return cleanInline(firstMeaningfulLine, Math.min(180, globalMemoryLimits.summaryChars));
}

export function matchesGlobalMemoryAudience(
  audience: GlobalMemoryAudience,
  binding: { role: MatterSessionRole; contextMode: MatterContextMode },
): boolean {
  if (binding.contextMode !== 'collaborate') return false;
  if (audience === 'coordinators') return binding.role === 'coordinator';
  return true;
}

function deltaKind(entry: GlobalMemoryEntry): 'removed' | 'added' | 'updated' {
  if (entry.deletedAt) return 'removed';
  return entry.createdAt === entry.updatedAt ? 'added' : 'updated';
}

export function formatGlobalMemoryUpdatesEnvelope(input: {
  deltas: readonly GlobalMemoryEntry[];
  latestRevision: number;
  hasMcp: boolean;
  localOverrideKeys?: ReadonlySet<string>;
  budgetChars?: number;
}): string {
  const budget = input.budgetChars ?? globalMemoryLimits.inlineDeltaBudgetChars;
  const shown = input.deltas.slice(0, globalMemoryLimits.maxDeltaEntries);
  const omitted = Math.max(0, input.deltas.length - shown.length);

  const inlineLines = shown.map((entry) => {
    const kind = deltaKind(entry);
    const title = cleanInline(entry.title, 80);
    if (kind === 'removed') {
      return `- [removed] ${entry.key} (${title}) — 已废止，请勿继续沿用`;
    }
    const overrideNote = input.localOverrideKeys?.has(entry.key)
      ? '（本事项已有同名局部覆写）'
      : '';
    const rawBody =
      entry.content.trim().length <= globalMemoryLimits.maxInlineEntryContentChars
        ? cleanInline(entry.content, globalMemoryLimits.maxInlineEntryContentChars)
        : cleanInline(entry.summary || entry.content, 160);
    return `- [${kind}] ${entry.key} (${title})${overrideNote}: ${rawBody}`;
  });

  const inlineTotalChars = inlineLines.reduce((acc, line) => acc + line.length + 1, 0);
  const canInlineAll =
    omitted === 0 &&
    inlineTotalChars <= budget &&
    shown.every(
      (entry) =>
        Boolean(entry.deletedAt) ||
        entry.content.trim().length <= globalMemoryLimits.maxInlineEntryContentChars,
    );

  const mode: 'inline' | 'pointer' = canInlineAll ? 'inline' : 'pointer';
  const bodyLines = canInlineAll
    ? inlineLines
    : shown.map((entry) => {
        const kind = deltaKind(entry);
        const title = cleanInline(entry.title, 70);
        if (kind === 'removed') {
          return `- [removed] ${entry.key} (${title}) — 已废止`;
        }
        const overrideNote = input.localOverrideKeys?.has(entry.key) ? '（本事项有局部覆写）' : '';
        const summary = cleanInline(entry.summary || entry.content, 110);
        return `- [${kind}] ${entry.key} (${title})${overrideNote}: ${summary}`;
      });

  if (omitted > 0) {
    bodyLines.push(`- …另有 ${omitted} 条全局公共记忆变更`);
  }

  const header = `revision=${input.latestRevision} | count=${input.deltas.length} | mode=${mode}`;
  const footer = canInlineAll
    ? input.hasMcp
      ? '[hint] 以上全局公共记忆更新已同步至本会话，本轮起直接遵守；完整列表可调 matter_global_memory_list。'
      : '[hint] 以上全局公共记忆更新已同步至本会话，本轮起直接遵守；完整列表可用 pier matter global-memory list。'
    : input.hasMcp
      ? '[hint] 全局公共记忆有更新：按需调 matter_global_memory_list 或 matter_context 读取完整规则正文。'
      : '[hint] 全局公共记忆有更新：按需运行 pier matter global-memory get <key> 读取完整规则正文。';

  const body = [header, ...bodyLines, footer]
    .join('\n')
    .replace(/<\/?pier-global-memory-updates>/gi, (tag) => '&lt;' + tag.slice(1));

  return `${GLOBAL_UPDATES_OPEN}\n${body}\n${GLOBAL_UPDATES_CLOSE}`;
}

export function appendGlobalMemoryUpdatesEnvelope(text: string, envelope: string): string {
  const base = text.trimEnd();
  return base ? `${base}\n\n${envelope}` : envelope;
}

export function parseGlobalMemoryUpdatesEnvelope(rawText: string): {
  text: string;
  updates?: ParsedGlobalMemoryUpdatesEnvelope;
} {
  if (!rawText || !rawText.includes(GLOBAL_UPDATES_OPEN)) {
    return { text: rawText };
  }
  const match = GLOBAL_UPDATES_REGEX.exec(rawText);
  if (!match) return { text: rawText };
  const lines = match[1]!.split('\n');
  const firstLine = lines.find((line) => line.startsWith('revision=')) ?? '';
  let revision = 0;
  let count = 0;
  let mode: 'inline' | 'pointer' = 'inline';
  for (const seg of firstLine.split(' | ')) {
    if (seg.startsWith('revision=')) revision = Number(seg.slice(9)) || 0;
    else if (seg.startsWith('count=')) count = Number(seg.slice(6)) || 0;
    else if (seg.startsWith('mode=')) {
      const m = seg.slice(5).trim();
      if (m === 'inline' || m === 'pointer') mode = m;
    }
  }
  const keys: string[] = [];
  for (const line of lines) {
    const m = /^- \[(?:added|updated|removed)\] ([a-z0-9][a-z0-9._-]{0,63})\b/.exec(line.trim());
    if (m?.[1]) keys.push(m[1]);
  }
  if (!revision && !count && !keys.length) {
    return { text: rawText };
  }
  return {
    text: rawText.slice(0, match.index).trimEnd(),
    updates: {
      revision,
      count: count || keys.length,
      keys,
      mode,
    },
  };
}
