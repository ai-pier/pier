import type {
  SessionGroup,
  SessionGroupDetachInput,
  SessionGroupDetachResult,
  SessionGroupListResponse,
} from '@ai-pier/core';

type RequestJson = <T>(path: string, init: RequestInit) => Promise<T>;

export interface SpawnSessionGroupMemberInput {
  agent: string;
  provider?: string;
  model?: string;
  effort?: string;
  cwd?: string;
  text?: string;
  requestId?: string;
}

export interface CreateSessionGroupInput {
  mode: 'link' | 'spawn';
  sourceSessionId: string;
  targetSessionId?: string;
  title?: string;
  activate?: boolean;
  reason?: string;
  spawn?: SpawnSessionGroupMemberInput;
}

export interface AddSessionGroupMemberInput {
  mode: 'link' | 'spawn';
  sessionId?: string;
  sourceSessionId?: string;
  activate?: boolean;
  reason?: string;
  spawn?: SpawnSessionGroupMemberInput;
}

export interface SessionGroupMutationResponse {
  group: SessionGroup;
  addedSessionId: string;
}

export interface SwitchSessionGroupInput {
  toSessionId: string;
  expectedActiveSessionId?: string;
  expectedRevision?: number;
  reason?: string;
  requestId?: string;
  injectHandoffContext?: boolean;
}

export interface SwitchSessionGroupResponse {
  group: SessionGroup;
  fromSessionId: string;
  handoffContextDelivered?: boolean;
}

export function listSessionGroupsRequest(
  request: RequestJson,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionGroupListResponse>('/api/session-groups', {
    signal: options.signal,
  });
}

export function getSessionGroupRequest(
  request: RequestJson,
  groupId: string,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionGroup>('/api/session-groups/' + encodeURIComponent(groupId), {
    signal: options.signal,
  });
}

export function createSessionGroupRequest(
  request: RequestJson,
  input: CreateSessionGroupInput,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionGroupMutationResponse>('/api/session-groups', {
    signal: options.signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  });
}

export function addSessionGroupMemberRequest(
  request: RequestJson,
  groupId: string,
  input: AddSessionGroupMemberInput,
  options: { signal?: AbortSignal } = {},
) {
  return request<SessionGroupMutationResponse>(
    '/api/session-groups/' + encodeURIComponent(groupId) + '/members',
    {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export function switchSessionGroupRequest(
  request: RequestJson,
  groupId: string,
  input: SwitchSessionGroupInput,
  options: { signal?: AbortSignal } = {},
) {
  return request<SwitchSessionGroupResponse>(
    '/api/session-groups/' + encodeURIComponent(groupId) + '/switch',
    {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}

export type DetachMemberOptions = SessionGroupDetachInput & { signal?: AbortSignal };

export function detachSessionGroupMemberRequest(
  request: RequestJson,
  groupId: string,
  sessionId: string,
  options: DetachMemberOptions = {},
) {
  const params = new URLSearchParams();
  if (options.expectedRevision !== undefined)
    params.set('expectedRevision', String(options.expectedRevision));
  if (options.promoteSessionId) params.set('promoteSessionId', options.promoteSessionId);
  if (options.strictPromote) params.set('strictPromote', 'true');
  if (options.reason) params.set('reason', options.reason);
  const query = params.toString();
  return request<SessionGroupDetachResult>(
    '/api/session-groups/' +
      encodeURIComponent(groupId) +
      '/members/' +
      encodeURIComponent(sessionId) +
      (query ? '?' + query : ''),
    {
      signal: options.signal,
      method: 'DELETE',
    },
  );
}
