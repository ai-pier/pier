import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { routingRolePattern } from '@ai-pier/core/routing';
import { formatCompactReceiptInline, type DeliveryReceipt } from './delivery-receipt.ts';

export const maxDispatchedPromptChars = 64_000;

export const contextPackLimits = {
  maxPacksPerMatter: 12,
  maxPackChars: 2000,
  maxTotalPacksChars: 12_000,
  maxRefMemoryKeys: 6,
  maxRefSessions: 6,
  maxRefItemCharsMcp: 160,
  maxTotalContextRefsCharsMcp: 1200,
  maxRefMemoryPreviewCharsNoMcp: 600,
  maxRefSessionSummaryCharsNoMcp: 240,
  maxTotalContextRefsCharsNoMcp: 2400,
  maxRefMemoryPreviewChars: 600,
  maxRefSessionSummaryChars: 240,
  maxTotalContextRefsChars: 2400,
} as const;

export const contextPackRolePattern = /^(default|[a-z][a-z0-9_-]{0,31})$/;

export const contextPackRoleSchema = z
  .string()
  .trim()
  .regex(contextPackRolePattern, '约束包角色键须为 default 或有效路由角色标识。');

export const contextPacksSchema = z.record(
  contextPackRoleSchema,
  z.string().trim().min(1).max(contextPackLimits.maxPackChars),
);

export const contextPacksPatchSchema = z.record(
  contextPackRoleSchema,
  z.union([z.string().max(contextPackLimits.maxPackChars), z.null()]),
);

const memoryKeyRefPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export const dispatchContextRefsSchema = z.strictObject({
  memoryKeys: z
    .array(z.string().trim().regex(memoryKeyRefPattern))
    .max(contextPackLimits.maxRefMemoryKeys)
    .optional()
    .describe('引用当前事项（含可见祖先）的共享记忆键列表，只读注入紧凑摘要。'),
  sessionIds: z
    .array(z.string().trim().min(1).max(200))
    .max(contextPackLimits.maxRefSessions)
    .optional()
    .describe('引用当前事项内其他会话的已登记 note/receipt 作为只读上下文（禁止跨事项越权）。'),
});

export type MatterContextPacks = Record<string, string>;
export type MatterContextPacksPatch = Record<string, string | null>;
export type DispatchContextRefs = z.infer<typeof dispatchContextRefsSchema>;

export const contextPacksJsonSchema = {
  type: 'object',
  maxProperties: contextPackLimits.maxPacksPerMatter,
  additionalProperties: false,
  patternProperties: {
    [contextPackRolePattern.source]: {
      type: 'string',
      minLength: 1,
      maxLength: contextPackLimits.maxPackChars,
    },
  },
} as const;

export const contextPacksPatchJsonSchema = {
  anyOf: [
    { type: 'null' },
    {
      type: 'object',
      maxProperties: contextPackLimits.maxPacksPerMatter,
      additionalProperties: false,
      patternProperties: {
        [contextPackRolePattern.source]: {
          anyOf: [{ type: 'null' }, { type: 'string', maxLength: contextPackLimits.maxPackChars }],
        },
      },
    },
  ],
} as const;

export const dispatchContextRefsJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    memoryKeys: {
      type: 'array',
      maxItems: contextPackLimits.maxRefMemoryKeys,
      items: { type: 'string', pattern: memoryKeyRefPattern.source },
    },
    sessionIds: {
      type: 'array',
      maxItems: contextPackLimits.maxRefSessions,
      items: { type: 'string', minLength: 1, maxLength: 200 },
    },
  },
} as const;

export function cleanContextPackRole(rawRole: string): string {
  const role = rawRole.trim();
  if (!contextPackRolePattern.test(role)) {
    throw new PierError(
      'invalid_request',
      '约束包角色键必须是 "default" 或有效路由角色标识（如 work / review / debug）。',
      400,
    );
  }
  return role;
}

export function cleanContextPackContent(rawContent: string): string {
  const content = rawContent.trim();
  if (!content) {
    throw new PierError('invalid_request', '约束包内容不能为空。', 400);
  }
  if (content.length > contextPackLimits.maxPackChars) {
    throw new PierError(
      'invalid_request',
      `单个约束包内容不能超过 ${contextPackLimits.maxPackChars} 字符。`,
      400,
    );
  }
  return content;
}

function assertPackTotals(packs: MatterContextPacks): MatterContextPacks | undefined {
  const entries = Object.entries(packs);
  if (entries.length === 0) return undefined;
  if (entries.length > contextPackLimits.maxPacksPerMatter) {
    throw new PierError(
      'invalid_request',
      `单个事项最多配置 ${contextPackLimits.maxPacksPerMatter} 个派发约束包。`,
      400,
    );
  }
  let totalChars = 0;
  for (const [, text] of entries) totalChars += text.length;
  if (totalChars > contextPackLimits.maxTotalPacksChars) {
    throw new PierError(
      'invalid_request',
      `事项派发约束包总字符数不能超过 ${contextPackLimits.maxTotalPacksChars}。`,
      400,
    );
  }
  return packs;
}

export function cleanContextPacks(
  raw: MatterContextPacks | undefined | null,
): MatterContextPacks | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PierError('invalid_request', 'contextPacks 必须是角色到约束文本的键值对象。', 400);
  }
  const result: MatterContextPacks = {};
  for (const [rawRole, rawText] of Object.entries(raw)) {
    if (typeof rawText !== 'string') {
      throw new PierError('invalid_request', '约束包内容必须是字符串。', 400);
    }
    const role = cleanContextPackRole(rawRole);
    result[role] = cleanContextPackContent(rawText);
  }
  return assertPackTotals(result);
}

export function mergeContextPacks(
  current: MatterContextPacks | undefined,
  patch: MatterContextPacksPatch | null | undefined,
): MatterContextPacks | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new PierError('invalid_request', 'contextPacks 更新参数无效。', 400);
  }
  const next: MatterContextPacks = { ...(current ?? {}) };
  for (const [rawRole, rawValue] of Object.entries(patch)) {
    const role = cleanContextPackRole(rawRole);
    if (rawValue === null) {
      delete next[role];
      continue;
    }
    if (typeof rawValue !== 'string') {
      throw new PierError('invalid_request', '约束包内容必须是字符串或 null。', 400);
    }
    const trimmed = rawValue.trim();
    if (!trimmed) {
      delete next[role];
    } else {
      next[role] = cleanContextPackContent(trimmed);
    }
  }
  return assertPackTotals(next);
}

export function parseStoredContextPacks(
  raw: string | null | undefined,
  onInvalid?: (reason: string) => void,
): MatterContextPacks | undefined {
  if (!raw) return undefined;
  const fail = (reason: string) => {
    if (onInvalid) onInvalid(reason);
    else console.warn(`[matters] ignoring invalid stored context_packs_json: ${reason}`);
    return undefined;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return fail('malformed_json');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return fail('not_object');
  }
  const entries = Object.entries(parsed as Record<string, unknown>);
  if (entries.length === 0) return undefined;
  if (entries.length > contextPackLimits.maxPacksPerMatter) {
    return fail('too_many_packs');
  }
  const out: MatterContextPacks = {};
  let totalChars = 0;
  for (const [key, value] of entries) {
    if (!contextPackRolePattern.test(key)) return fail(`invalid_role:${key}`);
    if (typeof value !== 'string') return fail(`non_string:${key}`);
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > contextPackLimits.maxPackChars) {
      return fail(`invalid_length:${key}`);
    }
    totalChars += trimmed.length;
    if (totalChars > contextPackLimits.maxTotalPacksChars) {
      return fail('total_chars_exceeded');
    }
    out[key] = trimmed;
  }
  return out;
}

export interface ResolvedContextPack {
  role: string;
  content: string;
  matterId: string;
  matterTitle: string;
  inherited: boolean;
}

/**
 * Resolve a dispatch context pack nearest-first:
 * own[role] -> nearest ancestor[role] -> own['default'] -> nearest ancestor['default'].
 */
export function resolveEffectiveContextPack(
  matter: { id: string; title: string; contextPacks?: MatterContextPacks },
  ancestors: readonly { id: string; title: string; contextPacks?: MatterContextPacks }[],
  role: string,
): ResolvedContextPack | undefined {
  const normalizedRole = routingRolePattern.test(role) ? role : 'work';
  const chain = [
    { ...matter, inherited: false },
    ...[...ancestors].reverse().map((a) => ({ ...a, inherited: true })),
  ];
  for (const lookupRole of normalizedRole === 'default'
    ? ['default']
    : [normalizedRole, 'default']) {
    for (const node of chain) {
      const content = node.contextPacks?.[lookupRole];
      if (content) {
        return {
          role: lookupRole,
          content,
          matterId: node.id,
          matterTitle: node.title,
          inherited: node.inherited,
        };
      }
    }
  }
  return undefined;
}

export interface ResolvedMemoryRef {
  key: string;
  title: string;
  content: string;
  inherited?: boolean;
}

export interface ResolvedSessionRef {
  sessionId: string;
  title?: string;
  workState: string;
  summary?: string;
  lastDigest?: string;
  receipt?: DeliveryReceipt;
  delegationGoal?: string;
  delegationStatus?: string;
}

function truncateText(text: string, maxChars: number): string {
  const cleaned = text.trim();
  if (maxChars <= 0) return '';
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars === 1) return '…';
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

function collapseOneLine(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const CONTEXT_OPEN = '<pier-matter-context>\n';
const CONTEXT_CLOSE = '\n</pier-matter-context>\n\n';
const CONTEXT_WRAPPER_OVERHEAD = CONTEXT_OPEN.length + CONTEXT_CLOSE.length;
const MCP_REFS_PULL_HINT = '[hint] 以上为轻量索引，全文按需调 matter_context / session_read。';

function fitPackSection(pack: ResolvedContextPack, budget: number): string | undefined {
  const scopeTag = pack.inherited ? ` inherited=${pack.matterTitle}` : '';
  const header = `[pack role=${pack.role}${scopeTag}]\n`;
  if (budget <= header.length + 12) return undefined;
  const full = `${header}${pack.content}`;
  if (full.length <= budget) return full;
  const body = truncateText(pack.content, budget - header.length);
  return body ? `${header}${body}` : undefined;
}

function fitMemoryRefsSection(
  memoryRefs: readonly ResolvedMemoryRef[],
  budget: number,
  targetHasMcp: boolean,
): string | undefined {
  const header = '[memory_refs]';
  if (!memoryRefs.length || budget <= header.length + 24) return undefined;
  const lines: string[] = [header];
  let used = header.length;
  for (const ref of memoryRefs) {
    const remainingForLine = budget - used - 1;
    if (remainingForLine < 20) break;
    const lineBudget = targetHasMcp
      ? Math.min(contextPackLimits.maxRefItemCharsMcp, remainingForLine)
      : remainingForLine;
    const titleLabel = targetHasMcp ? truncateText(collapseOneLine(ref.title), 40) : ref.title;
    let prefix = `- ${ref.key} (${titleLabel}${ref.inherited ? ', inherited' : ''}): `;
    if (targetHasMcp && lineBudget - prefix.length < 16) {
      prefix = `- ${ref.key}: `;
    }
    const maxBody = lineBudget - prefix.length;
    if (maxBody < 8) break;
    const sourceText = targetHasMcp ? collapseOneLine(ref.content) : ref.content;
    const body = truncateText(
      sourceText,
      targetHasMcp ? maxBody : Math.min(contextPackLimits.maxRefMemoryPreviewCharsNoMcp, maxBody),
    );
    if (!body) continue;
    const line = `${prefix}${body}`;
    if (used + 1 + line.length > budget) break;
    lines.push(line);
    used += 1 + line.length;
  }
  return lines.length > 1 ? lines.join('\n') : undefined;
}

function fitSessionRefsSection(
  sessionRefs: readonly ResolvedSessionRef[],
  budget: number,
  targetHasMcp: boolean,
): string | undefined {
  const header = '[session_refs]';
  if (!sessionRefs.length || budget <= header.length + 24) return undefined;
  const lines: string[] = [header];
  let used = header.length;
  for (const ref of sessionRefs) {
    const remainingForLine = budget - used - 1;
    if (remainingForLine < 20) break;
    const lineBudget = targetHasMcp
      ? Math.min(contextPackLimits.maxRefItemCharsMcp, remainingForLine)
      : remainingForLine;
    const baseParts = [
      `sessionId=${ref.sessionId}`,
      ...(!targetHasMcp && ref.title && ref.title !== ref.sessionId
        ? [`title=${truncateText(collapseOneLine(ref.title), 48)}`]
        : []),
      `state=${ref.workState}`,
      ...(ref.delegationStatus ? [`delegation=${ref.delegationStatus}`] : []),
    ];
    let line = `- ${baseParts.join(' | ')}`;
    if (line.length > lineBudget) {
      line = truncateText(line, lineBudget);
    }
    if (used + 1 + line.length > budget) break;
    if (ref.receipt) {
      const receiptMax = targetHasMcp
        ? Math.max(0, lineBudget - line.length - ' | receipt=""'.length)
        : 200;
      if (receiptMax >= 16) {
        const candidate = `${line} | receipt=${JSON.stringify(formatCompactReceiptInline(ref.receipt, Math.min(receiptMax, 120)))}`;
        if (candidate.length <= lineBudget && used + 1 + candidate.length <= budget) {
          line = candidate;
        }
      }
    }
    const noteText = ref.summary || ref.lastDigest || ref.delegationGoal;
    if (noteText) {
      const notePrefix = ' | note=';
      const availForJson = lineBudget - line.length - notePrefix.length;
      const cleanNote = targetHasMcp ? collapseOneLine(noteText) : noteText;
      let targetChars = Math.min(
        targetHasMcp
          ? contextPackLimits.maxRefItemCharsMcp
          : contextPackLimits.maxRefSessionSummaryCharsNoMcp,
        availForJson - 2,
      );
      while (targetChars >= 10) {
        const candidate = `${line}${notePrefix}${JSON.stringify(truncateText(cleanNote, targetChars))}`;
        if (candidate.length <= lineBudget && used + 1 + candidate.length <= budget) {
          line = candidate;
          break;
        }
        targetChars -= Math.max(8, Math.ceil(targetChars / 4));
      }
    }
    lines.push(line);
    used += 1 + line.length;
  }
  return lines.length > 1 ? lines.join('\n') : undefined;
}

/**
 * Assemble a compact `<pier-matter-context>` preamble for dispatched child sessions.
 * - Always preserves the original `text` untouched.
 * - Pull-first when `targetHasMcp !== false`: refs carry lightweight index + 1-line
 *   summaries (`<= 160` chars/item, `<= 1,200` chars total including pull hint).
 * - Without Pier MCP (`targetHasMcp === false`): bounded inline previews (`<= 2,400` chars).
 * - Enforces the hard final prompt ceiling (`<= maxTotalChars`, default `64_000`), trimming
 *   refs first and context pack second when space is tight.
 * - Returns `text` verbatim (zero extra characters) when nothing is configured or fits.
 */
export function prependDispatchContextPreamble(
  text: string,
  input: {
    pack?: ResolvedContextPack;
    memoryRefs?: readonly ResolvedMemoryRef[];
    sessionRefs?: readonly ResolvedSessionRef[];
    targetHasMcp?: boolean;
    maxTotalChars?: number;
  },
): string {
  const maxTotalChars = input.maxTotalChars ?? maxDispatchedPromptChars;
  if (text.length > maxTotalChars) {
    throw new PierError('invalid_request', `派发任务正文长度不能超过 ${maxTotalChars} 字符。`, 400);
  }
  const hasAny =
    Boolean(input.pack) || Boolean(input.memoryRefs?.length) || Boolean(input.sessionRefs?.length);
  if (!hasAny) return text;

  const innerBudget = maxTotalChars - text.length - CONTEXT_WRAPPER_OVERHEAD;
  if (innerBudget <= 0) return text;

  const targetHasMcp = input.targetHasMcp !== false;
  const maxRefsBudget = targetHasMcp
    ? contextPackLimits.maxTotalContextRefsCharsMcp
    : contextPackLimits.maxTotalContextRefsCharsNoMcp;

  const sections: string[] = [];
  let usedInner = 0;

  // Higher retention priority: pack first, then refs (so tight budgets trim/omit refs before pack).
  if (input.pack) {
    const packSection = fitPackSection(input.pack, innerBudget);
    if (packSection) {
      sections.push(packSection);
      usedInner += packSection.length;
    }
  }

  const sepBeforeRefs = sections.length > 0 ? 2 : 0;
  const totalRefsAllowance = Math.min(maxRefsBudget, innerBudget - usedInner - sepBeforeRefs);
  const reservePullHint =
    targetHasMcp &&
    (Boolean(input.memoryRefs?.length) || Boolean(input.sessionRefs?.length)) &&
    totalRefsAllowance > MCP_REFS_PULL_HINT.length + 48
      ? MCP_REFS_PULL_HINT.length + 2
      : 0;
  let refsRemaining = Math.max(0, totalRefsAllowance - reservePullHint);
  let addedAnyRef = false;

  if (input.memoryRefs?.length && refsRemaining > 0) {
    const memSection = fitMemoryRefsSection(input.memoryRefs, refsRemaining, targetHasMcp);
    if (memSection) {
      sections.push(memSection);
      usedInner += (sections.length > 1 ? 2 : 0) + memSection.length;
      refsRemaining -= memSection.length;
      addedAnyRef = true;
    }
  }

  if (input.sessionRefs?.length && refsRemaining > 2) {
    const sepBetweenRefs =
      input.memoryRefs?.length && sections.some((s) => s.startsWith('[memory_refs]')) ? 2 : 0;
    const sessSection = fitSessionRefsSection(
      input.sessionRefs,
      refsRemaining - sepBetweenRefs,
      targetHasMcp,
    );
    if (sessSection) {
      sections.push(sessSection);
      addedAnyRef = true;
    }
  }

  if (addedAnyRef && reservePullHint > 0) {
    sections.push(MCP_REFS_PULL_HINT);
  }

  if (sections.length === 0) return text;
  const finalText = `${CONTEXT_OPEN}${sections.join('\n\n')}${CONTEXT_CLOSE}${text}`;
  if (finalText.length > maxTotalChars) {
    throw new PierError('invalid_request', `派发最终正文超过 ${maxTotalChars} 字符上限。`, 400);
  }
  return finalText;
}
