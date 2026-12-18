import type { QuotaView } from '@ai-pier/core';
import type { UsageJsonClient } from './client.ts';
import type {
  QuotaOverviewResponse,
  QuotaRefreshParams,
  QuotaSessionResponse,
} from './quota-model.ts';

export function buildQuotaOverviewPath(deviceId?: string): string {
  return (
    '/api/plugins/usage/quota' +
    (deviceId ? '?' + new URLSearchParams({ deviceId }).toString() : '')
  );
}
export function buildSessionQuotaPath(sessionId: string): string {
  return '/api/plugins/usage/sessions/' + encodeURIComponent(sessionId) + '/quota';
}
export class QuotaClient {
  private readonly client: UsageJsonClient;
  constructor(client: UsageJsonClient) {
    this.client = client;
  }
  list(options: { deviceId?: string; signal?: AbortSignal } = {}): Promise<QuotaOverviewResponse> {
    return this.client.requestJson(buildQuotaOverviewPath(options.deviceId), {
      signal: options.signal,
    });
  }
  refresh(params: QuotaRefreshParams, signal?: AbortSignal): Promise<QuotaView> {
    return this.client.requestJson('/api/plugins/usage/quota/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal,
    });
  }
  session(sessionId: string, signal?: AbortSignal): Promise<QuotaSessionResponse> {
    return this.client.requestJson(buildSessionQuotaPath(sessionId), { signal });
  }
  refreshSession(sessionId: string, signal?: AbortSignal): Promise<QuotaSessionResponse> {
    return this.client.requestJson(buildSessionQuotaPath(sessionId) + '/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
      signal,
    });
  }
}
