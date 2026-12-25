import type {
  CreateSessionShareInput,
  IssueSessionGrantInput,
  IssuedSessionGrant,
  SessionGrantSummary,
  SessionShare,
} from '@ai-pier/core';

type RequestFn = <T>(path: string, init?: RequestInit) => Promise<T>;

export function listSessionSharesRequest(
  request: RequestFn,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionShare[]>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/shares',
    options,
  );
}

export function createSessionShareRequest(
  request: RequestFn,
  sessionId: string,
  input: CreateSessionShareInput,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionShare>('/api/sessions/' + encodeURIComponent(sessionId) + '/shares', {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      password: input.password,
      ...(input.mode !== undefined && { mode: input.mode }),
      ...(input.ttlHours !== undefined && { ttlHours: input.ttlHours }),
    }),
  });
}

export function updateSessionSharePasswordRequest(
  request: RequestFn,
  sessionId: string,
  shareId: string,
  password: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<{ ok: true }>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/shares/' + encodeURIComponent(shareId),
    {
      ...options,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password }),
    },
  );
}

export function revokeSessionShareRequest(
  request: RequestFn,
  sessionId: string,
  shareId: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<{ ok: true }>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/shares/' + encodeURIComponent(shareId),
    { ...options, method: 'DELETE' },
  );
}

export function issueSessionGrantRequest(
  request: RequestFn,
  sessionId: string,
  input: IssueSessionGrantInput = {},
  options: { signal?: AbortSignal } = {},
) {
  return request<IssuedSessionGrant>('/api/sessions/' + encodeURIComponent(sessionId) + '/grants', {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...(input.mode !== undefined && { mode: input.mode }),
      ...(input.ttlSeconds !== undefined && { ttlSeconds: input.ttlSeconds }),
      ...(input.subject !== undefined && { subject: input.subject }),
    }),
  });
}

export function listSessionGrantsRequest(
  request: RequestFn,
  sessionId: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionGrantSummary[]>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/grants',
    options,
  );
}

export function revokeSessionGrantRequest(
  request: RequestFn,
  sessionId: string,
  grantId: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<{ ok: true }>(
    '/api/sessions/' + encodeURIComponent(sessionId) + '/grants/' + encodeURIComponent(grantId),
    { ...options, method: 'DELETE' },
  );
}
