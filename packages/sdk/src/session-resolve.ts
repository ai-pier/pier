import type { ResolveSessionInput, ResolveSessionResult } from '@ai-pier/core';

export interface SessionResolveTransport {
  resolveRequest<T>(path: string, init?: RequestInit): Promise<T>;
}

/**
 * Resolve a single native session directly on the target Pier daemon and
 * immediately upsert it into the local catalog (and Hub when connected).
 */
export function resolveSessionRequest(
  request: <T>(path: string, init: RequestInit) => Promise<T>,
  input: ResolveSessionInput,
  options: { signal?: AbortSignal } = {},
): Promise<ResolveSessionResult> {
  return request<ResolveSessionResult>('/api/sessions/resolve', {
    signal: options.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      agent: input.agent,
      ...(input.nativeId !== undefined && { nativeId: input.nativeId }),
      ...(input.hint !== undefined && { hint: input.hint }),
      ...(input.syncToHub !== undefined && { syncToHub: input.syncToHub }),
    }),
  });
}
