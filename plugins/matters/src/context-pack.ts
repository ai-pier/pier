import { z } from 'zod';
import { PierError } from '@ai-pier/core';
import { routingRolePattern } from '@ai-pier/core/routing';
import { formatCompactReceiptInline, type DeliveryReceipt } from './delivery-receipt.ts';

export const contextPackLimits = {
  maxPacksPerMatter: 12,
  maxPackChars: 2000,
  maxTotalPacksChars: 12_000,
  maxRefMemoryKeys: 6,
  maxRefSessions: 6,
  maxRefMemoryPreviewChars: 1200,
  maxRefSessionSummaryChars: 360,
  maxTotalContextRefsChars: 4000,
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
): MatterContextPacks | undefined {
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    const out: MatterContextPacks = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (contextPackRolePattern.test(key) && typeof value === 'string' && value.trim()) {
        out[key] = value.trim().slice(0, contextPackLimits.maxPackChars);
      }
    }
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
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
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, Math.max(1, maxChars - 1)).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

/**
 * Assemble a compact `<pier-matter-context>` preamble for dispatched child sessions.
 * Returns the original `text` untouched (zero extra characters) when neither a
 * matching context pack nor any contextRefs are present.
 */
export function prependDispatchContextPreamble(
  text: string,
  input: {
    pack?: ResolvedContextPack;
    memoryRefs?: readonly ResolvedMemoryRef[];
    sessionRefs?: readonly ResolvedSessionRef[];
  },
): string {
  const sections: string[] = [];

  if (input.pack) {
    const scopeTag = input.pack.inherited ? ` inherited=${input.pack.matterTitle}` : '';
    sections.push(`[pack role=${input.pack.role}${scopeTag}]\n${input.pack.content}`);
  }

  let refBudget = contextPackLimits.maxTotalContextRefsChars;

  if (input.memoryRefs?.length) {
    const lines: string[] = [];
    for (const ref of input.memoryRefs) {
      if (refBudget <= 40) break;
      const bodyBudget = Math.min(contextPackLimits.maxRefMemoryPreviewChars, refBudget - 32);
      const body = truncateText(ref.content, bodyBudget);
      const entry = `- ${ref.key} (${ref.title}${ref.inherited ? ', inherited' : ''}): ${body}`;
      lines.push(entry);
      refBudget -= entry.length + 1;
    }
    if (lines.length) {
      sections.push(`[memory_refs]\n${lines.join('\n')}`);
    }
  }

  if (input.sessionRefs?.length) {
    const lines: string[] = [];
    for (const ref of input.sessionRefs) {
      if (refBudget <= 40) break;
      const parts = [
        `sessionId=${ref.sessionId}`,
        ...(ref.title && ref.title !== ref.sessionId
          ? [`title=${truncateText(ref.title, 60)}`]
          : []),
        `state=${ref.workState}`,
      ];
      if (ref.delegationStatus) parts.push(`delegation=${ref.delegationStatus}`);
      if (ref.receipt) {
        parts.push(`receipt=${JSON.stringify(formatCompactReceiptInline(ref.receipt, 200))}`);
      }
      const noteText = ref.summary || ref.lastDigest || ref.delegationGoal;
      if (noteText) {
        const noteBudget = Math.min(
          contextPackLimits.maxRefSessionSummaryChars,
          Math.max(40, refBudget - parts.join(' | ').length - 16),
        );
        parts.push(`note=${JSON.stringify(truncateText(noteText, noteBudget))}`);
      }
      const entry = `- ${parts.join(' | ')}`;
      lines.push(entry);
      refBudget -= entry.length + 1;
    }
    if (lines.length) {
      sections.push(`[session_refs]\n${lines.join('\n')}`);
    }
  }

  if (sections.length === 0) return text;
  const block = `<pier-matter-context>\n${sections.join('\n\n')}\n</pier-matter-context>`;
  return `${block}\n\n${text}`;
}
