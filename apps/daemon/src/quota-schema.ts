import { z } from 'zod';
import type { LocalQuotaReadResult, QuotaView, SessionQuotaAttribution } from '@ai-pier/core';

export const quotaId = z.string().min(1).max(256);
export const quotaTime = z.iso.datetime({ precision: undefined });
const decimal = z
  .string()
  .max(128)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/);
const percent = z.number().finite().min(0).max(100);
export const quotaOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('runtime'), agent: quotaId }),
  z.strictObject({ kind: z.literal('provider'), providerId: quotaId }),
]);
export const quotaScopeSchema = z.strictObject({
  quotaScopeId: quotaId,
  accountGeneration: quotaId,
});
export const quotaTargetSchema = quotaScopeSchema.extend({
  deviceId: quotaId,
  sourceBindingId: quotaId,
  owner: quotaOwnerSchema,
});
const amount = {
  unit: z.enum(['credits', 'requests', 'tokens', 'currency', 'other']),
  currency: quotaId.optional(),
  unitLabel: quotaId.optional(),
};
export const quotaMetricSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({ kind: z.literal('percent'), usedPercent: percent, remainingPercent: percent })
    .refine(
      (v) => Math.abs(v.usedPercent + v.remainingPercent - 100) < 0.000001,
      'inconsistent percentage',
    ),
  z.strictObject({
    kind: z.literal('amount'),
    remaining: decimal.optional(),
    used: decimal.optional(),
    limit: decimal.optional(),
    ...amount,
  }),
  z.strictObject({ kind: z.literal('unlimited'), used: decimal.optional(), ...amount }),
  z.strictObject({ kind: z.literal('unknown') }),
]);
export const quotaWindowSchema = z.strictObject({
  id: quotaId,
  label: quotaId,
  modelMatch: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('all') }),
    z.strictObject({ kind: z.literal('models'), modelIds: z.array(quotaId).max(128) }),
    z.strictObject({
      kind: z.literal('group'),
      groupId: quotaId,
      modelIds: z.array(quotaId).max(128).optional(),
    }),
    z.strictObject({ kind: z.literal('unknown') }),
  ]),
  metric: quotaMetricSchema,
  windowSeconds: z.number().finite().positive().optional(),
  resetsAt: quotaTime.optional(),
  observedAt: quotaTime,
  source: z.enum(['active', 'event', 'history']),
  state: z.enum(['allowed', 'warning', 'exhausted', 'disabled', 'unknown']).optional(),
  upstreamActive: z.boolean().optional(),
});
export const quotaSnapshotFields = {
  version: z.literal(1),
  label: quotaId,
  observedAt: quotaTime,
  completeness: z.enum(['complete', 'partial']),
  windows: z.array(quotaWindowSchema).max(64),
  plan: z.strictObject({ id: quotaId.optional(), label: quotaId.optional() }).optional(),
  extraUsage: z
    .strictObject({
      enabled: z.boolean().optional(),
      metric: quotaMetricSchema.optional(),
      resetsAt: quotaTime.optional(),
    })
    .optional(),
};
export const quotaSnapshotSchema = z.strictObject({
  ...quotaSnapshotFields,
  target: quotaTargetSchema,
});
const unavailable = z.strictObject({
  kind: z.literal('unavailable'),
  reason: z.enum([
    'unsupported',
    'not-observed',
    'auth-required',
    'not-subscription',
    'scope-unverified',
    'schema-unverified',
    'source-unavailable',
  ]),
});
const failed = z.strictObject({
  kind: z.literal('failed'),
  code: z.enum(['rate-limited', 'timeout', 'protocol-error', 'upstream-error']),
  retryAt: quotaTime.optional(),
});
export const localQuotaReadSchema: z.ZodType<LocalQuotaReadResult> = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('available'),
    snapshot: z.strictObject({ ...quotaSnapshotFields, scope: quotaScopeSchema }),
  }),
  unavailable,
  failed,
]);
export const quotaViewSchema: z.ZodType<QuotaView> = z.strictObject({
  capabilities: z
    .strictObject({
      passive: z.boolean(),
      active: z.enum(['supported', 'unsupported', 'experimental']),
    })
    .optional(),
  target: quotaTargetSchema,
  current: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('available'), snapshot: quotaSnapshotSchema }),
    unavailable,
    failed,
  ]),
  lastSnapshot: quotaSnapshotSchema.optional(),
  freshness: z.enum(['fresh', 'stale']),
  connectivity: z.enum(['online', 'offline']),
  fetchedAt: quotaTime.optional(),
  nextRefreshAt: quotaTime.optional(),
});
const model = z.strictObject({
  id: quotaId,
  basis: z.enum(['running', 'selected', 'last-response']),
  observedAt: quotaTime,
});
const attributionBase = { observedAt: quotaTime, model: model.optional() };
export const localQuotaAttributionSchema = z.discriminatedUnion('channel', [
  z.strictObject({
    ...attributionBase,
    channel: z.literal('native'),
    nativeMode: z.enum(['subscription', 'api-key', 'unknown']),
    scope: quotaScopeSchema.optional(),
  }),
  z.strictObject({
    ...attributionBase,
    channel: z.literal('provider'),
    providerId: quotaId,
    scope: quotaScopeSchema.optional(),
  }),
  z.strictObject({ ...attributionBase, channel: z.literal('external-gateway'), reason: quotaId }),
  z.strictObject({
    ...attributionBase,
    channel: z.literal('unknown'),
    reason: z.enum(['missing-provenance', 'conflict', 'source-unavailable']),
  }),
]);
const hostAttributionBase = {
  ...attributionBase,
  sessionId: quotaId,
  deviceId: quotaId,
  sourceBindingId: quotaId,
  agent: quotaId,
};
export const quotaAttributionSchema: z.ZodType<SessionQuotaAttribution> = z.discriminatedUnion(
  'channel',
  [
    z.strictObject({
      ...hostAttributionBase,
      channel: z.literal('native'),
      nativeMode: z.enum(['subscription', 'api-key', 'unknown']),
      quotaTarget: quotaTargetSchema.optional(),
    }),
    z.strictObject({
      ...hostAttributionBase,
      channel: z.literal('provider'),
      providerId: quotaId,
      providerLabel: quotaId,
      quotaTarget: quotaTargetSchema.optional(),
    }),
    z.strictObject({
      ...hostAttributionBase,
      channel: z.literal('external-gateway'),
      reason: quotaId,
    }),
    z.strictObject({
      ...hostAttributionBase,
      channel: z.literal('unknown'),
      reason: z.enum(['missing-provenance', 'conflict', 'source-unavailable']),
    }),
  ],
);
