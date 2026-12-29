import type {
  SuccessionGroupSummary,
  SuccessionPolicy,
  SuccessionPolicyPatch,
  SuccessionProposal,
  TriggerSuccessionInput,
} from './model.ts';

export type SuccessionRequester =
  | { requestJson<T>(path: string, init?: RequestInit): Promise<T> }
  | { request<T>(path: string, init?: RequestInit): Promise<T> };

export function buildSuccessionProposalsPath(params?: {
  sessionId?: string;
  groupId?: string;
  status?: string;
  limit?: number;
}): string {
  const qs = new URLSearchParams();
  if (params?.sessionId) qs.set('sessionId', params.sessionId);
  if (params?.groupId) qs.set('groupId', params.groupId);
  if (params?.status) qs.set('status', params.status);
  if (params?.limit !== undefined) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return query ? `/api/plugins/succession/proposals?${query}` : '/api/plugins/succession/proposals';
}

export class SuccessionClient {
  private readonly requester: SuccessionRequester;

  constructor(requester: SuccessionRequester) {
    this.requester = requester;
  }

  private send<T>(path: string, init: RequestInit = {}): Promise<T> {
    if ('requestJson' in this.requester && typeof this.requester.requestJson === 'function') {
      return this.requester.requestJson<T>(path, init);
    }
    return (this.requester as { request<R>(p: string, i?: RequestInit): Promise<R> }).request<T>(
      path,
      init,
    );
  }

  getPolicy(): Promise<{
    policy: SuccessionPolicy;
    canEdit: boolean;
    groups?: SuccessionGroupSummary[];
  }> {
    return this.send('/api/plugins/succession/policy');
  }

  updatePolicy(patch: SuccessionPolicyPatch): Promise<{ policy: SuccessionPolicy }> {
    return this.send('/api/plugins/succession/policy', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }

  listProposals(params?: {
    sessionId?: string;
    groupId?: string;
    status?: string;
    limit?: number;
  }): Promise<{
    proposals: SuccessionProposal[];
    redirect?: { targetSessionId: string; reason?: string };
  }> {
    return this.send(buildSuccessionProposalsPath(params));
  }

  listHistory(limit = 50): Promise<{ history: SuccessionProposal[] }> {
    return this.send(`/api/plugins/succession/history?limit=${limit}`);
  }

  executeProposal(
    id: string,
    input: TriggerSuccessionInput = {},
  ): Promise<{ proposal: SuccessionProposal }> {
    return this.send(`/api/plugins/succession/proposals/${encodeURIComponent(id)}/execute`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  snoozeProposal(id: string, minutes?: number): Promise<{ proposal: SuccessionProposal }> {
    return this.send(`/api/plugins/succession/proposals/${encodeURIComponent(id)}/snooze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(minutes !== undefined ? { minutes } : {}),
    });
  }

  skipProposal(id: string): Promise<{ proposal: SuccessionProposal }> {
    return this.send(`/api/plugins/succession/proposals/${encodeURIComponent(id)}/skip`, {
      method: 'POST',
    });
  }

  triggerSession(
    sessionId: string,
    input: TriggerSuccessionInput = {},
  ): Promise<{ proposal: SuccessionProposal }> {
    return this.send(`/api/plugins/succession/sessions/${encodeURIComponent(sessionId)}/trigger`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
}
