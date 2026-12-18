import type { SessionQuotaAttribution } from '@ai-pier/core';

export interface QuotaAttributionClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}
/** The authenticated SDK transport owns origin, credentials and error handling. */
export function readQuotaAttribution(
  client: QuotaAttributionClient,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionQuotaAttribution> {
  if (!sessionId || sessionId.length > 512) throw new Error('Invalid session ID');
  return client.requestJson<SessionQuotaAttribution>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/quota-attribution',
    { signal: options.signal },
  );
}
