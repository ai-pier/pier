import type { SessionQueueCancelResult, SessionQueueListResult } from '@ai-pier/core';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

export function readSessionQueue(
  request: RequestFn,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionQueueListResult> {
  return request<SessionQueueListResult>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/queue',
    { signal: options.signal },
  );
}

export function cancelSessionQueuedMessage(
  request: RequestFn,
  sessionId: string,
  queuedId: string,
  options: { signal?: AbortSignal } = {},
): Promise<SessionQueueCancelResult> {
  return request<SessionQueueCancelResult>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/queue/' + encodeURIComponent(queuedId),
    { signal: options.signal, method: 'DELETE' },
  );
}
