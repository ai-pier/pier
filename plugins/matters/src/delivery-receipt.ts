import { z } from 'zod';
import { PierError } from '@ai-pier/core';

export const deliveryReceiptOutcomes = ['ready', 'blocked', 'changes_requested', 'info'] as const;
export type DeliveryReceiptOutcome = (typeof deliveryReceiptOutcomes)[number];

export const deliveryReceiptTestStatuses = ['passed', 'failed', 'skipped'] as const;
export type DeliveryReceiptTestStatus = (typeof deliveryReceiptTestStatuses)[number];

export const deliveryReceiptLimits = {
  commitShaChars: 64,
  branchChars: 120,
  testSummaryChars: 200,
  maxArtifacts: 8,
  artifactPathChars: 240,
  artifactNoteChars: 120,
  nextActionChars: 240,
  maxFindingCount: 9999,
  maxChangedFilesCount: 100_000,
} as const;

export interface DeliveryReceiptFindings {
  p0?: number;
  p1?: number;
  p2?: number;
}

export interface DeliveryReceiptArtifact {
  path: string;
  note?: string;
}

export interface DeliveryReceipt {
  outcome?: DeliveryReceiptOutcome;
  commitSha?: string;
  branch?: string;
  changedFilesCount?: number;
  testStatus?: DeliveryReceiptTestStatus;
  testSummary?: string;
  findings?: DeliveryReceiptFindings;
  artifacts?: DeliveryReceiptArtifact[];
  nextAction?: string;
}

const findingCountSchema = z.number().int().min(0).max(deliveryReceiptLimits.maxFindingCount);

export const deliveryReceiptFindingsSchema = z.strictObject({
  p0: findingCountSchema.optional(),
  p1: findingCountSchema.optional(),
  p2: findingCountSchema.optional(),
});

export const deliveryReceiptArtifactInputSchema = z.union([
  z.string().trim().min(1).max(deliveryReceiptLimits.artifactPathChars),
  z.strictObject({
    path: z.string().trim().min(1).max(deliveryReceiptLimits.artifactPathChars),
    note: z.string().trim().min(1).max(deliveryReceiptLimits.artifactNoteChars).optional(),
  }),
]);

export const deliveryReceiptSchema = z.strictObject({
  outcome: z
    .enum(deliveryReceiptOutcomes)
    .optional()
    .describe('交付结论：ready（可验收）、blocked（阻塞）、changes_requested（需返工）或 info。'),
  commitSha: z
    .string()
    .trim()
    .min(1)
    .max(deliveryReceiptLimits.commitShaChars)
    .optional()
    .describe('本次交付对应的 git commit SHA（短或长 SHA）。'),
  branch: z
    .string()
    .trim()
    .min(1)
    .max(deliveryReceiptLimits.branchChars)
    .optional()
    .describe('本次交付所在分支名。'),
  changedFilesCount: z
    .number()
    .int()
    .min(0)
    .max(deliveryReceiptLimits.maxChangedFilesCount)
    .optional()
    .describe('变更文件数量。'),
  testStatus: z
    .enum(deliveryReceiptTestStatuses)
    .optional()
    .describe('测试状态：passed / failed / skipped。'),
  testSummary: z
    .string()
    .trim()
    .min(1)
    .max(deliveryReceiptLimits.testSummaryChars)
    .optional()
    .describe('测试简短摘要（如 "42 passed, 0 failed"）。'),
  findings: deliveryReceiptFindingsSchema
    .optional()
    .describe('评审/巡检问题计数：{ p0, p1, p2 }。'),
  artifacts: z
    .array(deliveryReceiptArtifactInputSchema)
    .max(deliveryReceiptLimits.maxArtifacts)
    .optional()
    .describe('关键产物路径或 { path, note } 数组。'),
  nextAction: z
    .string()
    .trim()
    .min(1)
    .max(deliveryReceiptLimits.nextActionChars)
    .optional()
    .describe('建议主控下一步动作。'),
});

export const deliveryReceiptJsonSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    outcome: { type: 'string', enum: [...deliveryReceiptOutcomes] },
    commitSha: { type: 'string', minLength: 1, maxLength: deliveryReceiptLimits.commitShaChars },
    branch: { type: 'string', minLength: 1, maxLength: deliveryReceiptLimits.branchChars },
    changedFilesCount: {
      type: 'integer',
      minimum: 0,
      maximum: deliveryReceiptLimits.maxChangedFilesCount,
    },
    testStatus: { type: 'string', enum: [...deliveryReceiptTestStatuses] },
    testSummary: {
      type: 'string',
      minLength: 1,
      maxLength: deliveryReceiptLimits.testSummaryChars,
    },
    findings: {
      type: 'object',
      additionalProperties: false,
      properties: {
        p0: { type: 'integer', minimum: 0, maximum: deliveryReceiptLimits.maxFindingCount },
        p1: { type: 'integer', minimum: 0, maximum: deliveryReceiptLimits.maxFindingCount },
        p2: { type: 'integer', minimum: 0, maximum: deliveryReceiptLimits.maxFindingCount },
      },
    },
    artifacts: {
      type: 'array',
      maxItems: deliveryReceiptLimits.maxArtifacts,
      items: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: deliveryReceiptLimits.artifactPathChars },
          {
            type: 'object',
            additionalProperties: false,
            required: ['path'],
            properties: {
              path: {
                type: 'string',
                minLength: 1,
                maxLength: deliveryReceiptLimits.artifactPathChars,
              },
              note: {
                type: 'string',
                minLength: 1,
                maxLength: deliveryReceiptLimits.artifactNoteChars,
              },
            },
          },
        ],
      },
    },
    nextAction: { type: 'string', minLength: 1, maxLength: deliveryReceiptLimits.nextActionChars },
  },
} as const;

export function normalizeDeliveryReceipt(raw: unknown): DeliveryReceipt | undefined {
  if (raw === undefined || raw === null) return undefined;
  const parsed = deliveryReceiptSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new PierError(
      'invalid_request',
      first?.message ? `结构化交付回执无效：${first.message}` : '结构化交付回执格式无效。',
      400,
    );
  }
  const data = parsed.data;
  const findings =
    data.findings &&
    (data.findings.p0 !== undefined ||
      data.findings.p1 !== undefined ||
      data.findings.p2 !== undefined)
      ? {
          ...(data.findings.p0 !== undefined && { p0: data.findings.p0 }),
          ...(data.findings.p1 !== undefined && { p1: data.findings.p1 }),
          ...(data.findings.p2 !== undefined && { p2: data.findings.p2 }),
        }
      : undefined;
  const artifacts = data.artifacts?.length
    ? data.artifacts.map((item) =>
        typeof item === 'string'
          ? { path: item }
          : { path: item.path, ...(item.note && { note: item.note }) },
      )
    : undefined;
  const receipt: DeliveryReceipt = {
    ...(data.outcome && { outcome: data.outcome }),
    ...(data.commitSha && { commitSha: data.commitSha }),
    ...(data.branch && { branch: data.branch }),
    ...(data.changedFilesCount !== undefined && { changedFilesCount: data.changedFilesCount }),
    ...(data.testStatus && { testStatus: data.testStatus }),
    ...(data.testSummary && { testSummary: data.testSummary }),
    ...(findings && { findings }),
    ...(artifacts && { artifacts }),
    ...(data.nextAction && { nextAction: data.nextAction }),
  };
  return Object.keys(receipt).length > 0 ? receipt : undefined;
}

export function parseStoredDeliveryReceipt(
  raw: string | null | undefined,
): DeliveryReceipt | undefined {
  if (!raw) return undefined;
  try {
    const parsed = deliveryReceiptSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) return undefined;
    return normalizeDeliveryReceipt(parsed.data);
  } catch {
    return undefined;
  }
}

function cleanCompact(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\|/g, '／')
    .replace(/\s+/g, ' ')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return cleaned.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
}

export function hasCoreDeliveryEvidence(receipt?: DeliveryReceipt): boolean {
  if (!receipt) return false;
  return Boolean(
    receipt.commitSha ||
    receipt.testStatus ||
    receipt.findings ||
    (receipt.artifacts && receipt.artifacts.length > 0) ||
    receipt.nextAction,
  );
}

export function receiptNeedsDeepRead(receipt?: DeliveryReceipt): boolean {
  if (!receipt || !receipt.outcome) return true;
  if (receipt.outcome === 'blocked' || receipt.outcome === 'changes_requested') return true;
  if (receipt.testStatus === 'failed') return true;
  if ((receipt.findings?.p0 ?? 0) > 0 || (receipt.findings?.p1 ?? 0) > 0) return true;
  if (!hasCoreDeliveryEvidence(receipt)) return true;
  return false;
}

export function formatCompactReceiptFields(receipt: DeliveryReceipt): string[] {
  const parts: string[] = [];
  if (receipt.outcome) parts.push(`outcome=${receipt.outcome}`);
  if (receipt.commitSha) {
    const sha = /^[0-9a-fA-F]{13,64}$/.test(receipt.commitSha)
      ? receipt.commitSha.slice(0, 12)
      : cleanCompact(receipt.commitSha, 24);
    parts.push(`commit=${sha}`);
  }
  if (receipt.branch) parts.push(`branch=${cleanCompact(receipt.branch, 48)}`);
  if (receipt.changedFilesCount !== undefined) parts.push(`files=${receipt.changedFilesCount}`);
  if (receipt.testStatus || receipt.testSummary) {
    const label =
      receipt.testStatus && receipt.testSummary
        ? `${receipt.testStatus}(${cleanCompact(receipt.testSummary, 80)})`
        : receipt.testStatus
          ? receipt.testStatus
          : cleanCompact(receipt.testSummary!, 80);
    parts.push(`tests=${label.includes(' ') ? JSON.stringify(label) : label}`);
  }
  if (receipt.findings) {
    const counts = [
      `P0:${receipt.findings.p0 ?? 0}`,
      `P1:${receipt.findings.p1 ?? 0}`,
      `P2:${receipt.findings.p2 ?? 0}`,
    ].join('/');
    parts.push(`findings=${counts}`);
  }
  if (receipt.artifacts?.length) {
    const preview = receipt.artifacts
      .slice(0, 3)
      .map((a) => cleanCompact(a.path, 48))
      .join(',');
    const suffix = receipt.artifacts.length > 3 ? `,+${receipt.artifacts.length - 3}` : '';
    parts.push(`artifacts=${JSON.stringify(preview + suffix)}`);
  }
  if (receipt.nextAction) {
    parts.push(`next=${JSON.stringify(cleanCompact(receipt.nextAction, 120))}`);
  }
  return parts;
}

export function formatCompactReceiptInline(receipt: DeliveryReceipt, maxChars = 220): string {
  const joined = formatCompactReceiptFields(receipt).join('; ');
  return cleanCompact(joined, maxChars);
}
