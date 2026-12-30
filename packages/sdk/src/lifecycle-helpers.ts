import type { HistoryRequest, ToolBodyRef } from '@ai-pier/core';

export function pierQueryKeys(scope: string) {
  if (!scope.trim()) throw new TypeError('A pier cache scope is required');
  const root = ['pier', scope] as const;
  const sessions = [...root, 'session'] as const;
  const session = (id: string) => [...sessions, id] as const;
  const conversations = (id: string) => [...session(id), 'conversation'] as const;
  return {
    root,
    sessions,
    session,
    catalog: [...root, 'catalog'] as const,
    detail: (id: string, recentTurns?: number, toolBodies?: 'on-demand') => {
      const key = [...session(id), 'detail'] as const;
      if (toolBodies) return [...key, recentTurns ?? null, toolBodies] as const;
      return recentTurns === undefined ? key : ([...key, recentTurns] as const);
    },
    history: (id: string, { before, turns, toolBodies }: HistoryRequest) =>
      [...session(id), 'history', turns, before, toolBodies] as const,
    toolBody: (id: string, { turnId, itemId, revision }: ToolBodyRef) =>
      [...session(id), 'tool-body', turnId, itemId, revision] as const,
    live: (id: string) => [...session(id), 'live'] as const,
    operation: (id: string, requestId: string) => [...session(id), 'operation', requestId] as const,
    conversations,
    conversation: (id: string, turns: number) => [...conversations(id), turns] as const,
  };
}

export function containsInput(snapshot: unknown, turnId: string, inputId: string) {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('messages' in snapshot) ||
    !Array.isArray(snapshot.messages)
  )
    return false;
  return snapshot.messages.some(
    (message: unknown) =>
      message !== null &&
      typeof message === 'object' &&
      'role' in message &&
      message.role === 'user' &&
      'turnId' in message &&
      message.turnId === turnId &&
      'sourceMessageId' in message &&
      message.sourceMessageId === inputId,
  );
}

export function httpStatus(error: unknown) {
  return error && typeof error === 'object' && 'status' in error && typeof error.status === 'number'
    ? error.status
    : undefined;
}

export function isPierAccessDenied(error: unknown) {
  const status = httpStatus(error);
  return status === 401 || status === 403 || status === 404;
}

/** Hide a previously cached snapshot after the source denies access to it. */
export function visiblePierData<T>(data: T | undefined, error: unknown): T | undefined {
  return isPierAccessDenied(error) ? undefined : data;
}
