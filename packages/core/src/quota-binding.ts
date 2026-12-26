import type { Adapter } from './adapter.ts';
import type { Agent } from './index.ts';
import type { LocalSessionQuotaAttribution, SessionQuotaAttribution } from './quota-attribution.ts';
import type {
  LocalQuotaReadResult,
  LocalQuotaScope,
  QuotaCapabilities,
  QuotaOwner,
  QuotaReadOptions,
  QuotaView,
} from './quota.ts';

export interface QuotaListOptions {
  /** Local process cancellation only; never serialized into RPC. */
  signal?: AbortSignal;
  /** Remaining end-to-end timeout budget in milliseconds. */
  timeoutMs?: number;
}

/** The only quota API exposed to node plugins: no adapters, launch material or credentials. */
export interface LocalQuotaService {
  list(options?: QuotaListOptions): Promise<QuotaView[]>;
  read(sourceBindingId: string, owner: QuotaOwner, options: QuotaReadOptions): Promise<QuotaView>;
  attribution(sessionId: string): Promise<SessionQuotaAttribution>;
}
/** A read-only source capability projection. Never includes the absolute profile path. */
export interface QuotaBinding {
  readonly sourceBindingId: string;
  readonly agent: Agent;
  readonly label: string;
  readonly quotaCapabilities: QuotaCapabilities;
  quotaScope(): Promise<LocalQuotaScope | undefined>;
  readQuota(options: QuotaReadOptions): Promise<LocalQuotaReadResult>;
  readQuotaAttribution(nativeId: string): Promise<LocalSessionQuotaAttribution>;
  assignedProvider(nativeId: string): string | undefined;
}
export interface SessionQuotaBinding {
  binding: QuotaBinding;
  nativeId: string;
}

/** Called only by the host's composition root; plugins receive the projection, not this input. */
export function createQuotaBinding(
  sourceBindingId: string,
  adapter: Adapter,
  label: string,
): QuotaBinding {
  return Object.freeze({
    sourceBindingId,
    agent: adapter.agent,
    label,
    quotaCapabilities: Object.freeze({
      ...(adapter.quotaCapabilities ?? { passive: false, active: 'unsupported' as const }),
    }),
    quotaScope: async () => adapter.quotaScope?.(),
    readQuota: async (options: QuotaReadOptions): Promise<LocalQuotaReadResult> => {
      options.signal?.throwIfAborted();
      return adapter.readQuota
        ? adapter.readQuota(options)
        : { kind: 'unavailable', reason: 'unsupported' };
    },
    readQuotaAttribution: async (nativeId: string): Promise<LocalSessionQuotaAttribution> =>
      adapter.readQuotaAttribution
        ? adapter.readQuotaAttribution(nativeId)
        : {
            channel: 'unknown',
            reason: 'missing-provenance',
            observedAt: new Date().toISOString(),
          },
    assignedProvider: (nativeId: string) => adapter.sessionProvider?.(nativeId),
  });
}
