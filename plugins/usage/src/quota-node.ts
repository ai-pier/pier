import { PierError, type LocalQuotaScope, type QuotaOwner } from '@ai-pier/core';
import type { PierNodePluginHost } from '@ai-pier/core/plugin';
import {
  quotaLimits,
  quotaListParamsSchema,
  quotaNodeResponseSchema,
  quotaNodeRefreshParamsSchema,
  quotaPayloadSize,
  quotaReadParamsSchema,
  type QuotaNodeResponse,
} from './quota-model.ts';

function parseMethodParams(
  raw: unknown,
  mode: 'cached' | 'refresh',
): {
  sourceBindingId: string;
  owner: QuotaOwner;
  timeoutMs?: number;
  expectedScope?: LocalQuotaScope;
  establishScope?: true;
} {
  if (mode === 'refresh') {
    const parsed = quotaNodeRefreshParamsSchema.safeParse(raw);
    if (!parsed.success)
      throw new PierError('invalid_request', 'Invalid quota refresh target params', 400);
    return parsed.data;
  }
  const parsed = quotaReadParamsSchema.safeParse(raw);
  if (!parsed.success)
    throw new PierError('invalid_request', 'Invalid quota read target params', 400);
  return parsed.data;
}
export function registerQuotaNode(host: PierNodePluginHost): void {
  if (!host.quota) throw new Error('usage quota requires an explicitly injected LocalQuotaService');
  function envelope(views: QuotaNodeResponse['views']): QuotaNodeResponse {
    if (views.some((view) => view.target.deviceId !== host.deviceId))
      throw new PierError('quota_protocol_error', 'Quota service returned a foreign device', 502);
    const result: QuotaNodeResponse = {
      version: 1,
      deviceId: host.deviceId,
      sources: [...new Set(views.map((view) => view.target.sourceBindingId))],
      views,
    };
    if (quotaPayloadSize(result) > quotaLimits.payloadBytes)
      throw new PierError('quota_payload_too_large', 'Quota payload exceeds the limit', 502);
    return quotaNodeResponseSchema.parse(result);
  }
  function combineSignal(base: AbortSignal, timeoutMs?: number): AbortSignal {
    if (timeoutMs !== undefined && Number.isFinite(timeoutMs) && timeoutMs > 0) {
      return AbortSignal.any([base, AbortSignal.timeout(Math.floor(timeoutMs))]);
    }
    return base;
  }
  host.registerMethod('usage.quota.list', async (raw, ctx) => {
    const parsed = quotaListParamsSchema.safeParse(raw);
    if (!parsed.success)
      throw new PierError('invalid_request', 'Invalid usage.quota.list params', 400);
    const signal = combineSignal(ctx.signal, parsed.data.timeoutMs);
    signal.throwIfAborted();
    return envelope(
      await host.quota.list({
        signal,
        ...(parsed.data.timeoutMs !== undefined && { timeoutMs: parsed.data.timeoutMs }),
      }),
    );
  });
  for (const [method, mode] of [
    ['usage.quota.read', 'cached'],
    ['usage.quota.refresh', 'refresh'],
  ] as const) {
    host.registerMethod(method, async (raw, ctx) => {
      const params = parseMethodParams(raw, mode);
      const signal = combineSignal(ctx.signal, params.timeoutMs);
      signal.throwIfAborted();
      if (params.establishScope) {
        const baseline = await host.quota.read(params.sourceBindingId, params.owner, {
          mode: 'cached',
          signal,
        });
        if (
          baseline.current.kind !== 'unavailable' ||
          baseline.current.reason !== 'scope-unverified' ||
          baseline.lastSnapshot ||
          baseline.capabilities?.active !== 'supported'
        )
          throw new PierError(
            'quota_scope_changed',
            'Initial quota scope is no longer unobserved',
            409,
          );
      }
      return envelope([
        await host.quota.read(params.sourceBindingId, params.owner, {
          mode,
          signal,
          ...(params.expectedScope && { expectedScope: params.expectedScope }),
        }),
      ]);
    });
  }
}
