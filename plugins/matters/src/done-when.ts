import { z } from 'zod';
import { PierError } from '@ai-pier/core';

export const doneWhenStatuses = ['pending', 'passed', 'failed', 'skipped'] as const;
export type DoneWhenStatus = (typeof doneWhenStatuses)[number];

export const doneWhenLimits = {
  maxItems: 20,
  maxTextChars: 240,
  maxEvidenceChars: 500,
  maxIdChars: 64,
} as const;

export interface DoneWhenItem {
  id: string;
  text: string;
  status: DoneWhenStatus;
  evidence?: string;
  updatedAt?: string;
}

export type DoneWhenItemInput =
  | string
  | {
      id?: string;
      text: string;
      status?: DoneWhenStatus;
      evidence?: string;
    };

export interface DoneWhenItemUpdate {
  id: string;
  status?: DoneWhenStatus;
  text?: string;
  evidence?: string | null;
}

export interface DoneWhenSummary {
  total: number;
  pending: number;
  passed: number;
  failed: number;
  skipped: number;
  resolved: number;
}

const doneWhenIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;

export const doneWhenItemObjectInputSchema = z.strictObject({
  id: z.string().trim().min(1).max(doneWhenLimits.maxIdChars).regex(doneWhenIdPattern).optional(),
  text: z.string().trim().min(1).max(doneWhenLimits.maxTextChars),
  status: z.enum(doneWhenStatuses).optional(),
  evidence: z.string().trim().max(doneWhenLimits.maxEvidenceChars).optional(),
});

export const doneWhenItemInputSchema = z.union([
  z.string().trim().min(1).max(doneWhenLimits.maxTextChars),
  doneWhenItemObjectInputSchema,
]);

export const doneWhenInputArraySchema = z
  .array(doneWhenItemInputSchema)
  .max(doneWhenLimits.maxItems);

export const doneWhenUpdateItemSchema = z.strictObject({
  id: z.string().trim().min(1).max(doneWhenLimits.maxIdChars),
  status: z.enum(doneWhenStatuses).optional(),
  text: z.string().trim().min(1).max(doneWhenLimits.maxTextChars).optional(),
  evidence: z.string().max(doneWhenLimits.maxEvidenceChars).nullable().optional(),
});

export const doneWhenUpdatesArraySchema = z
  .array(doneWhenUpdateItemSchema)
  .min(1)
  .max(doneWhenLimits.maxItems);

export const doneWhenInputJsonSchema = {
  type: 'array',
  maxItems: doneWhenLimits.maxItems,
  items: {
    anyOf: [
      { type: 'string', minLength: 1, maxLength: doneWhenLimits.maxTextChars },
      {
        type: 'object',
        additionalProperties: false,
        required: ['text'],
        properties: {
          id: {
            type: 'string',
            minLength: 1,
            maxLength: doneWhenLimits.maxIdChars,
            pattern: doneWhenIdPattern.source,
          },
          text: { type: 'string', minLength: 1, maxLength: doneWhenLimits.maxTextChars },
          status: { type: 'string', enum: [...doneWhenStatuses] },
          evidence: { type: 'string', maxLength: doneWhenLimits.maxEvidenceChars },
        },
      },
    ],
  },
} as const;

export const doneWhenUpdatesJsonSchema = {
  type: 'array',
  minItems: 1,
  maxItems: doneWhenLimits.maxItems,
  items: {
    type: 'object',
    additionalProperties: false,
    required: ['id'],
    properties: {
      id: { type: 'string', minLength: 1, maxLength: doneWhenLimits.maxIdChars },
      status: { type: 'string', enum: [...doneWhenStatuses] },
      text: { type: 'string', minLength: 1, maxLength: doneWhenLimits.maxTextChars },
      evidence: {
        anyOf: [{ type: 'null' }, { type: 'string', maxLength: doneWhenLimits.maxEvidenceChars }],
      },
    },
  },
} as const;

function cleanItemText(raw: string): string {
  const text = raw
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) {
    throw new PierError('invalid_request', '验收清单条目不能为空。', 400);
  }
  if (text.length > doneWhenLimits.maxTextChars) {
    throw new PierError(
      'invalid_request',
      `单条验收清单不能超过 ${doneWhenLimits.maxTextChars} 字。`,
      400,
    );
  }
  return text;
}

function cleanEvidence(raw: string | null | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > doneWhenLimits.maxEvidenceChars) {
    throw new PierError(
      'invalid_request',
      `验收留证说明不能超过 ${doneWhenLimits.maxEvidenceChars} 字。`,
      400,
    );
  }
  return trimmed;
}

function cleanExplicitId(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (!doneWhenIdPattern.test(trimmed)) {
    throw new PierError(
      'invalid_request',
      '验收清单条目 ID 仅支持字母、数字、点、横线或下划线（1-64 字符）。',
      400,
    );
  }
  return trimmed;
}

function allocateDoneWhenId(used: Set<string>, startIndex: number): string {
  let index = startIndex;
  while (used.has(`dw-${index}`)) index += 1;
  const id = `dw-${index}`;
  used.add(id);
  return id;
}

export function normalizeDoneWhenInput(
  raw: readonly DoneWhenItemInput[] | undefined,
  nowIso = new Date().toISOString(),
  existingById?: ReadonlyMap<string, DoneWhenItem>,
): DoneWhenItem[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) {
    throw new PierError('invalid_request', 'doneWhen 必须是数组。', 400);
  }
  if (raw.length === 0) return undefined;
  if (raw.length > doneWhenLimits.maxItems) {
    throw new PierError('invalid_request', `验收清单最多包含 ${doneWhenLimits.maxItems} 条。`, 400);
  }
  const usedIds = new Set<string>();
  const normalized: DoneWhenItem[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const entry = raw[i];
    if (typeof entry === 'string') {
      const id = allocateDoneWhenId(usedIds, i + 1);
      normalized.push({
        id,
        text: cleanItemText(entry),
        status: 'pending',
        updatedAt: nowIso,
      });
      continue;
    }
    if (!entry || typeof entry !== 'object' || typeof entry.text !== 'string') {
      throw new PierError('invalid_request', '验收清单条目格式无效。', 400);
    }
    const explicitId = cleanExplicitId(entry.id);
    if (explicitId && usedIds.has(explicitId)) {
      throw new PierError('invalid_request', `验收清单条目 ID 重复：${explicitId}`, 400);
    }
    const id = explicitId ?? allocateDoneWhenId(usedIds, i + 1);
    usedIds.add(id);
    const status = entry.status ?? 'pending';
    if (!doneWhenStatuses.includes(status)) {
      throw new PierError('invalid_request', `无效的验收项状态：${String(status)}`, 400);
    }
    const text = cleanItemText(entry.text);
    const evidence = cleanEvidence(entry.evidence);
    const prev = existingById?.get(id);
    const unchanged =
      prev && prev.text === text && prev.status === status && prev.evidence === evidence;
    normalized.push({
      id,
      text,
      status,
      ...(evidence !== undefined && { evidence }),
      updatedAt: unchanged ? (prev.updatedAt ?? nowIso) : nowIso,
    });
  }
  return normalized;
}

export function applyDoneWhenUpdates(
  current: readonly DoneWhenItem[] | undefined,
  updates: readonly DoneWhenItemUpdate[],
  nowIso = new Date().toISOString(),
): { items: DoneWhenItem[]; progressed: boolean } {
  if (!Array.isArray(updates) || updates.length === 0) {
    throw new PierError('invalid_request', 'doneWhenUpdates 至少需要一条更新记录。', 400);
  }
  if (updates.length > doneWhenLimits.maxItems) {
    throw new PierError(
      'invalid_request',
      `单次最多更新 ${doneWhenLimits.maxItems} 条验收清单。`,
      400,
    );
  }
  if (!current || current.length === 0) {
    throw new PierError('invalid_request', '当前托管单未配置验收清单，无法按条目核销。', 400);
  }
  const items = current.map((item) => ({ ...item }));
  const byId = new Map(items.map((item) => [item.id, item]));
  let progressed = false;

  for (const patch of updates) {
    const id = patch.id?.trim();
    const target = id ? byId.get(id) : undefined;
    if (!target) {
      throw new PierError('invalid_request', `未找到指定的验收项：${id || '(empty)'}`, 400);
    }
    if (patch.status === undefined && patch.text === undefined && patch.evidence === undefined) {
      throw new PierError(
        'invalid_request',
        `验收项 ${target.id} 至少需要提供 status、text 或 evidence 之一。`,
        400,
      );
    }
    let changed = false;
    if (patch.status !== undefined) {
      if (!doneWhenStatuses.includes(patch.status)) {
        throw new PierError('invalid_request', `无效的验收项状态：${String(patch.status)}`, 400);
      }
      if (target.status !== patch.status) {
        target.status = patch.status;
        changed = true;
        if (patch.status !== 'pending') progressed = true;
      }
    }
    if (patch.text !== undefined) {
      const nextText = cleanItemText(patch.text);
      if (target.text !== nextText) {
        target.text = nextText;
        changed = true;
      }
    }
    if (patch.evidence !== undefined) {
      const nextEvidence = cleanEvidence(patch.evidence);
      if (target.evidence !== nextEvidence) {
        if (nextEvidence === undefined) delete target.evidence;
        else target.evidence = nextEvidence;
        changed = true;
        if (nextEvidence !== undefined) progressed = true;
      }
    }
    if (changed) {
      target.updatedAt = nowIso;
    }
  }
  return { items, progressed };
}

export function mergeDoneWhenOnUpdate(
  current: readonly DoneWhenItem[] | undefined,
  nextDoneWhen: readonly DoneWhenItemInput[] | null | undefined,
  updates: readonly DoneWhenItemUpdate[] | undefined,
  nowIso = new Date().toISOString(),
): { items: DoneWhenItem[] | undefined; progressed: boolean } {
  if (nextDoneWhen !== undefined && updates !== undefined) {
    throw new PierError(
      'invalid_request',
      'doneWhen（全量替换）与 doneWhenUpdates（按条核销）不能同时传入。',
      400,
    );
  }
  if (nextDoneWhen !== undefined) {
    if (nextDoneWhen === null || nextDoneWhen.length === 0) {
      return { items: undefined, progressed: false };
    }
    const existingById = new Map((current ?? []).map((item) => [item.id, item]));
    const items = normalizeDoneWhenInput(nextDoneWhen, nowIso, existingById);
    const prevResolved = summarizeDoneWhen(current).resolved;
    const nextResolved = summarizeDoneWhen(items).resolved;
    return { items, progressed: nextResolved > prevResolved };
  }
  if (updates !== undefined) {
    return applyDoneWhenUpdates(current, updates, nowIso);
  }
  return { items: current ? current.map((item) => ({ ...item })) : undefined, progressed: false };
}

const storedDoneWhenSchema = z.array(
  z.object({
    id: z.string().min(1),
    text: z.string().min(1),
    status: z.enum(doneWhenStatuses),
    evidence: z.string().optional(),
    updatedAt: z.string().optional(),
  }),
);

export function parseStoredDoneWhen(raw: string | null | undefined): DoneWhenItem[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = storedDoneWhenSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.length === 0) return undefined;
    return parsed.data;
  } catch {
    return undefined;
  }
}

export function summarizeDoneWhen(items: readonly DoneWhenItem[] | undefined): DoneWhenSummary {
  if (!items || items.length === 0) {
    return { total: 0, pending: 0, passed: 0, failed: 0, skipped: 0, resolved: 0 };
  }
  let pending = 0;
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const item of items) {
    if (item.status === 'passed') passed += 1;
    else if (item.status === 'failed') failed += 1;
    else if (item.status === 'skipped') skipped += 1;
    else pending += 1;
  }
  return {
    total: items.length,
    pending,
    passed,
    failed,
    skipped,
    resolved: passed + skipped,
  };
}

function cleanSingleLine(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function formatDoneWhenEnvelopeLine(
  items: readonly DoneWhenItem[] | undefined,
): string | undefined {
  if (!items || items.length === 0) return undefined;
  const parts = items.slice(0, 8).map((item) => `[${item.id}] ${cleanSingleLine(item.text, 64)}`);
  const suffix = items.length > 8 ? ` (+${items.length - 8})` : '';
  return `done_when=${parts.join('; ')}${suffix}`;
}

export function formatDoneWhenCallbackField(
  items: readonly DoneWhenItem[] | undefined,
): string | undefined {
  if (!items || items.length === 0) return undefined;
  const summary = summarizeDoneWhen(items);
  const pendingItems = items.filter((item) => item.status === 'pending');
  const failedItems = items.filter((item) => item.status === 'failed');
  const detailParts: string[] = [];
  if (failedItems.length > 0) {
    const preview = failedItems
      .slice(0, 3)
      .map((item) => `${item.id}:${cleanSingleLine(item.text, 36)}`)
      .join(', ');
    detailParts.push(
      `failed=${preview}${failedItems.length > 3 ? ` +${failedItems.length - 3}` : ''}`,
    );
  }
  if (pendingItems.length > 0) {
    const preview = pendingItems
      .slice(0, 4)
      .map((item) => `${item.id}:${cleanSingleLine(item.text, 36)}`)
      .join(', ');
    detailParts.push(
      `pending=${preview}${pendingItems.length > 4 ? ` +${pendingItems.length - 4}` : ''}`,
    );
  }
  const base = `${summary.passed}/${summary.total} passed`;
  if (detailParts.length === 0) return `doneWhen=${base}`;
  return `doneWhen=${JSON.stringify(`${base} (${detailParts.join('; ')})`)}`;
}

export function hasPendingDoneWhen(items: readonly DoneWhenItem[] | undefined): boolean {
  return Boolean(items?.some((item) => item.status === 'pending' || item.status === 'failed'));
}

export function parseCliDoneWhenCheck(raw: string): DoneWhenItemUpdate {
  const trimmed = raw.trim();
  const eqIdx = trimmed.indexOf('=');
  if (eqIdx <= 0) {
    throw new PierError(
      'invalid_request',
      '核销参数格式无效，请使用 `<id>=<pending|passed|failed|skipped>[::<evidence>]`，例如 `dw-1=passed::单测通过`。',
      400,
    );
  }
  const id = trimmed.slice(0, eqIdx).trim();
  const rest = trimmed.slice(eqIdx + 1);
  const sepIdx = rest.indexOf('::');
  const rawStatus = (sepIdx >= 0 ? rest.slice(0, sepIdx) : rest).trim();
  const rawEvidence = sepIdx >= 0 ? rest.slice(sepIdx + 2).trim() : undefined;
  if (!doneWhenStatuses.includes(rawStatus as DoneWhenStatus)) {
    throw new PierError(
      'invalid_request',
      `无效的验收状态：${rawStatus}（可选：${doneWhenStatuses.join(' / ')}）`,
      400,
    );
  }
  return {
    id,
    status: rawStatus as DoneWhenStatus,
    ...(rawEvidence !== undefined && { evidence: rawEvidence || null }),
  };
}
