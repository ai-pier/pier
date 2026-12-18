import type { Agent } from './index.ts';
import type { LocalQuotaScope, QuotaTarget } from './quota.ts';

export interface SessionModelAttribution {
  id: string;
  basis: 'running' | 'selected' | 'last-response';
  observedAt: string;
}
export type QuotaAttributionUnknownReason =
  | 'missing-provenance'
  | 'conflict'
  | 'source-unavailable';
export interface SessionAttributionBase {
  sessionId: string;
  deviceId: string;
  sourceBindingId: string;
  agent: Agent;
  observedAt: string;
  model?: SessionModelAttribution;
}
export type SessionQuotaAttribution = SessionAttributionBase &
  (
    | {
        channel: 'native';
        nativeMode: 'subscription' | 'api-key' | 'unknown';
        quotaTarget?: QuotaTarget;
      }
    | {
        channel: 'provider';
        providerId: string;
        providerLabel: string;
        quotaTarget?: QuotaTarget;
      }
    | { channel: 'external-gateway'; reason: string }
    | { channel: 'unknown'; reason: QuotaAttributionUnknownReason }
  );
/** Source-owned lightweight metadata, without host identity or provider display labels. */
export type LocalSessionQuotaAttribution = Pick<SessionAttributionBase, 'observedAt' | 'model'> &
  (
    | {
        channel: 'native';
        nativeMode: 'subscription' | 'api-key' | 'unknown';
        scope?: LocalQuotaScope;
      }
    | { channel: 'provider'; providerId: string; scope?: LocalQuotaScope }
    | { channel: 'external-gateway'; reason: string }
    | { channel: 'unknown'; reason: QuotaAttributionUnknownReason }
  );
