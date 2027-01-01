import type { HistoryPage, SessionHistoryRequest, SessionPromptsResponse } from '@ai-pier/core';

type RequestFn = <T>(path: string, init: RequestInit) => Promise<T>;

export function readSessionHistoryRequest(
  request: RequestFn,
  id: string,
  {
    before,
    aroundTurn,
    turns,
    toolBodies,
    signal,
  }: SessionHistoryRequest & { signal?: AbortSignal },
) {
  const query = new URLSearchParams({ turns: String(turns) });
  if (before !== undefined) query.set('before', before);
  if (aroundTurn !== undefined) query.set('aroundTurn', aroundTurn);
  if (toolBodies) query.set('toolBodies', toolBodies);
  return request<HistoryPage>('/api/sessions/' + encodeURIComponent(id) + '/history?' + query, {
    signal,
  });
}

export function readSessionPromptsRequest(
  request: RequestFn,
  id: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionPromptsResponse>('/api/sessions/' + encodeURIComponent(id) + '/prompts', {
    signal: options.signal,
  });
}
