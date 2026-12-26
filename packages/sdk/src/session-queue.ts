import type {
  SendQueuedMessageNowIntent,
  SendQueuedMessageNowResult,
  SessionQueueCancelResult,
  SessionQueueListResult,
} from '@ai-pier/core';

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

export function sendSessionQueuedMessageNow(
  request: RequestFn,
  sessionId: string,
  queuedId: string,
  options: { signal?: AbortSignal; intent?: SendQueuedMessageNowIntent } = {},
): Promise<SendQueuedMessageNowResult> {
  const hasIntent = options.intent !== undefined;
  return request<SendQueuedMessageNowResult>(
    '/api/sessions/' +
      encodeURIComponent(sessionId) +
      '/queue/' +
      encodeURIComponent(queuedId) +
      '/send-now',
    {
      signal: options.signal,
      method: 'POST',
      ...(hasIntent && {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ intent: options.intent }),
      }),
    },
  );
}
