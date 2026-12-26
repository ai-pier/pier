import { z } from 'zod';
import { agentIdPattern, providerIdPattern, sourceIdPattern } from '@ai-pier/core';
import type { QuotaOwner, QuotaTarget, QuotaView, SessionQuotaAttribution } from '@ai-pier/core';

export const quotaLimits = { payloadBytes: 64 * 1024, scopes: 64, windows: 64 } as const;
const text = z.string().min(1).max(256);
const id = z
  .string()
  .min(1)
  .max(160)
  .refine((value) => !/[\\/\0]/.test(value));
const timestamp = z.iso.datetime();
const decimal = z
  .string()
  .max(128)
  .regex(/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/);
const percent = z.number().finite().min(0).max(100);
const unit = z.enum(['credits', 'requests', 'tokens', 'currency', 'other']);
export const quotaOwnerSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('runtime'), agent: z.string().regex(agentIdPattern) }),
  z.strictObject({ kind: z.literal('provider'), providerId: z.string().regex(providerIdPattern) }),
]);
export const quotaTargetSchema = z.strictObject({
  deviceId: id,
  sourceBindingId: z.string().regex(sourceIdPattern),
  owner: quotaOwnerSchema,
  quotaScopeId: id,
  accountGeneration: id,
});
const metricSchema = z.discriminatedUnion('kind', [
  z
    .strictObject({
      kind: z.literal('percent'),
      usedPercent: percent,
      remainingPercent: percent,
    })
    .refine((value) => Math.abs(value.usedPercent + value.remainingPercent - 100) < 1e-6),
  z.strictObject({
    kind: z.literal('amount'),
    remaining: decimal.optional(),
    used: decimal.optional(),
    limit: decimal.optional(),
    unit,
    currency: text.optional(),
    unitLabel: text.optional(),
  }),
  z.strictObject({
    kind: z.literal('unlimited'),
    used: decimal.optional(),
    unit,
    currency: text.optional(),
    unitLabel: text.optional(),
  }),
  z.strictObject({ kind: z.literal('unknown') }),
]);
const modelMatchSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('all') }),
  z.strictObject({ kind: z.literal('models'), modelIds: z.array(text).max(128) }),
  z.strictObject({
    kind: z.literal('group'),
    groupId: id,
    modelIds: z.array(text).max(128).optional(),
  }),
  z.strictObject({ kind: z.literal('unknown') }),
]);
export const quotaWindowSchema = z.strictObject({
  id,
  label: text,
  modelMatch: modelMatchSchema,
  metric: metricSchema,
  windowSeconds: z.number().finite().positive().optional(),
  resetsAt: timestamp.optional(),
  observedAt: timestamp,
  source: z.enum(['active', 'event', 'history']),
  state: z.enum(['allowed', 'warning', 'exhausted', 'disabled', 'unknown']).optional(),
  upstreamActive: z.boolean().optional(),
});
export const quotaSnapshotSchema = z.strictObject({
  version: z.literal(1),
  target: quotaTargetSchema,
  label: text,
  observedAt: timestamp,
  completeness: z.enum(['complete', 'partial']),
  windows: z.array(quotaWindowSchema).max(quotaLimits.windows),
  plan: z.strictObject({ id: text.optional(), label: text.optional() }).optional(),
  extraUsage: z
    .strictObject({
      enabled: z.boolean().optional(),
      metric: metricSchema.optional(),
      resetsAt: timestamp.optional(),
    })
    .optional(),
});
export const quotaReadResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('available'), snapshot: quotaSnapshotSchema }),
  z.strictObject({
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
  }),
  z.strictObject({
    kind: z.literal('failed'),
    code: z.enum(['rate-limited', 'timeout', 'protocol-error', 'upstream-error']),
    retryAt: timestamp.optional(),
  }),
]);
export const quotaViewSchema = z
  .strictObject({
    target: quotaTargetSchema,
    capabilities: z
      .strictObject({
        passive: z.boolean(),
        active: z.enum(['supported', 'unsupported', 'experimental']),
      })
      .optional(),
    current: quotaReadResultSchema,
    lastSnapshot: quotaSnapshotSchema.optional(),
    freshness: z.enum(['fresh', 'stale']),
    connectivity: z.enum(['online', 'offline']),
    fetchedAt: timestamp.optional(),
    nextRefreshAt: timestamp.optional(),
  })
  .refine(
    (value) =>
      (value.current.kind !== 'available' ||
        quotaTargetKey(value.current.snapshot.target) === quotaTargetKey(value.target)) &&
      (!value.lastSnapshot ||
        quotaTargetKey(value.lastSnapshot.target) === quotaTargetKey(value.target)),
    { message: 'Quota snapshot target must match the authenticated view target' },
  );
export const quotaListParamsSchema = z.strictObject({
  version: z.literal(1),
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export const quotaReadParamsSchema = z.strictObject({
  version: z.literal(1),
  sourceBindingId: z.string().regex(sourceIdPattern),
  owner: quotaOwnerSchema,
  timeoutMs: z.number().int().positive().max(120_000).optional(),
});
export const quotaRefreshParamsSchema = quotaReadParamsSchema.extend({ deviceId: id });
/** Trusted Hub-to-Node refresh fence, never accepted by the public HTTP refresh route. */
export const quotaNodeRefreshParamsSchema = z.union([
  quotaReadParamsSchema.extend({
    expectedScope: z.strictObject({ quotaScopeId: id, accountGeneration: id }),
  }),
  quotaReadParamsSchema.extend({ establishScope: z.literal(true) }),
]);
export const quotaNodeResponseSchema = z.strictObject({
  version: z.literal(1),
  deviceId: id,
  sources: z.array(id).max(quotaLimits.scopes),
  views: z.array(quotaViewSchema).max(quotaLimits.scopes),
});
const attributionBase = {
  sessionId: z.string().min(1).max(512),
  deviceId: id,
  sourceBindingId: z.string().regex(sourceIdPattern),
  agent: z.string().regex(agentIdPattern),
  observedAt: timestamp,
  model: z
    .strictObject({
      id: text,
      basis: z.enum(['running', 'selected', 'last-response']),
      observedAt: timestamp,
    })
    .optional(),
};
export const quotaAttributionSchema = z.discriminatedUnion('channel', [
  z.strictObject({
    ...attributionBase,
    channel: z.literal('native'),
    nativeMode: z.enum(['subscription', 'api-key', 'unknown']),
    quotaTarget: quotaTargetSchema.optional(),
  }),
  z.strictObject({
    ...attributionBase,
    channel: z.literal('provider'),
    providerId: id,
    providerLabel: text,
    quotaTarget: quotaTargetSchema.optional(),
  }),
  z.strictObject({
    ...attributionBase,
    channel: z.literal('external-gateway'),
    reason: text,
  }),
  z.strictObject({
    ...attributionBase,
    channel: z.literal('unknown'),
    reason: z.enum(['missing-provenance', 'conflict', 'source-unavailable']),
  }),
]);

export interface QuotaNodeResponse {
  version: 1;
  deviceId: string;
  sources: string[];
  views: QuotaView[];
}
export interface QuotaDeviceView {
  deviceId: string;
  deviceName: string;
  online: boolean;
  status: 'ready' | 'offline' | 'unsupported' | 'failed' | 'hidden';
  views: QuotaView[];
  /** Recomputed for this request, never taken from the device or mirror. */
  refreshableTargets?: string[];
  lastSeen?: string;
  code?: 'timeout' | 'protocol-error' | 'upstream-error';
}
export interface QuotaOverviewResponse {
  version: 1;
  devices: QuotaDeviceView[];
}
export interface QuotaSessionResponse {
  version: 1;
  attribution: SessionQuotaAttribution;
  quotaVisibility: 'visible' | 'hidden' | 'unavailable';
  view?: QuotaView;
  canRefresh: boolean;
}
export interface QuotaRefreshParams {
  version: 1;
  deviceId: string;
  sourceBindingId: string;
  owner: QuotaOwner;
}
export function quotaTargetKey(target: QuotaTarget): string {
  return JSON.stringify([
    target.deviceId,
    target.sourceBindingId,
    target.owner.kind,
    target.owner.kind === 'runtime' ? target.owner.agent : target.owner.providerId,
    target.quotaScopeId,
    target.accountGeneration,
  ]);
}
export function quotaOwnerKey(owner: QuotaOwner): string {
  return owner.kind === 'runtime' ? 'runtime:' + owner.agent : 'provider:' + owner.providerId;
}
export function quotaPayloadSize(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}
