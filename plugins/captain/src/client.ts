import type { Agent, Receipt } from '@ai-pier/core';
import type {
  CaptainBootstrapResponse,
  CaptainChoiceRecord,
  CaptainDecideInboxResponse,
  CaptainInboxItem,
  CaptainInboxState,
  CaptainInstance,
  CaptainLearnProgressResponse,
  CaptainPolicyEntry,
  CaptainProjectionResponse,
  CaptainRouteRecord,
  CaptainScope,
  CaptainStatusResponse,
  CaptainTriagePolicy,
} from './model.ts';
import type { SendCaptainMessageInput } from './schemas.ts';
import type {
  CaptainSelfHandoverInput,
  CaptainSelfHandoverResult,
} from './schemas-self-handover.ts';
import type {
  CaptainDelegationDetailResponse,
  CaptainMatterMemoriesListResponse,
  CaptainMatterMemoryDetail,
  CaptainSessionTailResponse,
} from './schemas-context.ts';

export interface CaptainRequester {
  request<T>(path: string, init?: RequestInit): Promise<T>;
}

export class CaptainClient {
  private readonly transport: CaptainRequester;

  constructor(transport: CaptainRequester) {
    this.transport = transport;
  }

  status(): Promise<CaptainStatusResponse> {
    return this.transport.request('/api/plugins/captain/status');
  }

  listCaptains(): Promise<{ captains: CaptainInstance[]; defaultCaptainId?: string }> {
    return this.transport.request('/api/plugins/captain/captains');
  }

  startCaptain(input: {
    id?: string;
    name?: string;
    agent?: Agent;
    provider?: string;
    model?: string;
    cwd?: string;
    prompt?: string;
    requestId?: string;
    scope?: CaptainScope;
  }): Promise<{
    captain: CaptainInstance;
    sessionId: string;
    generation: number;
    receipt?: Receipt;
    replayed: boolean;
  }> {
    return this.transport.request('/api/plugins/captain/captains/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  sendMessage(
    captainId: string,
    input: SendCaptainMessageInput,
  ): Promise<{ turnId?: string; requestId: string; receipt: Receipt }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/messages`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  updateCaptain(
    captainId: string,
    patch: {
      name?: string;
      enabled?: boolean;
      scope?: CaptainScope;
      setAsDefault?: boolean;
    },
  ): Promise<{ captain: CaptainInstance }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(patch),
      },
    );
  }

  deleteCaptain(captainId: string): Promise<{ deleted: boolean }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}`,
      { method: 'DELETE' },
    );
  }

  handoverCaptain(
    captainId?: string,
    input: CaptainSelfHandoverInput = {},
  ): Promise<CaptainSelfHandoverResult> {
    const trimmed = captainId?.trim();
    const path = trimmed
      ? `/api/plugins/captain/captains/${encodeURIComponent(trimmed)}/handover`
      : '/api/plugins/captain/handover';
    return this.transport.request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  updateExclusion(
    captainId: string,
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ): Promise<{ captain: CaptainInstance }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/exclusions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ matterId, mode }),
      },
    );
  }

  listPolicies(captainId: string): Promise<{ policies: CaptainPolicyEntry[] }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies`,
    );
  }

  upsertPolicy(
    captainId: string,
    key: string,
    value: string,
  ): Promise<{ policy: CaptainPolicyEntry }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      },
    );
  }

  deletePolicy(captainId: string, key: string): Promise<{ deleted: boolean }> {
    return this.transport.request(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
  }

  listRoutes(options?: {
    captainId?: string;
    limit?: number;
  }): Promise<{ routes: CaptainRouteRecord[] }> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/routes${suffix}`);
  }

  listChoices(options?: {
    captainId?: string;
    state?: string;
  }): Promise<{ choices: CaptainChoiceRecord[] }> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.state) qs.set('state', options.state);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/choices${suffix}`);
  }

  resolveChoice(
    choiceId: string,
    input: { optionId: string; expectedVersion: number },
  ): Promise<{ choice: CaptainChoiceRecord }> {
    return this.transport.request(
      `/api/plugins/captain/choices/${encodeURIComponent(choiceId)}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  listInbox(options?: {
    captainId?: string;
    state?: CaptainInboxState;
    limit?: number;
  }): Promise<{ items: CaptainInboxItem[] }> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.state) qs.set('state', options.state);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/inbox${suffix}`);
  }

  replyInbox(
    itemId: string,
    input: { text: string; expectedVersion: number; requestId?: string },
  ): Promise<{ item: CaptainInboxItem; receipt: Receipt }> {
    return this.transport.request(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/reply`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  snoozeInbox(
    itemId: string,
    input: { until?: string; durationMinutes?: number; expectedVersion: number },
  ): Promise<{ item: CaptainInboxItem }> {
    return this.transport.request(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/snooze`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  dismissInbox(
    itemId: string,
    expectedVersion?: number,
    reason?: string,
  ): Promise<{ item: CaptainInboxItem }> {
    return this.transport.request(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/dismiss`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          ...(expectedVersion !== undefined && { expectedVersion }),
          ...(reason && { reason }),
        }),
      },
    );
  }

  createInboxItem(input: {
    question: string;
    whyNeedsUser?: string;
    evidence?: string[];
    severity?: 'urgent' | 'decision' | 'attention';
    options?: Array<
      | string
      | {
          id?: string;
          label: string;
          effect?: string;
          recommended?: boolean;
          action?: 'reply' | 'dismiss';
        }
    >;
    matterId?: string;
    sourceMessageId?: string;
    sourceTurnId?: string;
    dedupeKey?: string;
    captainId?: string;
  }): Promise<{ ok: true; created: boolean; updated: boolean; item: CaptainInboxItem }> {
    return this.transport.request('/api/plugins/captain/inbox', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
  }

  projection(options?: { captainId?: string; limit?: number }): Promise<CaptainProjectionResponse> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.limit) qs.set('limit', String(options.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/projection${suffix}`);
  }

  bootstrap(options?: { captainId?: string }): Promise<CaptainBootstrapResponse> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/bootstrap${suffix}`);
  }

  decideInbox(
    itemId: string,
    input: {
      optionId?: string;
      replyText?: string;
      delegateToCaptain?: boolean;
      expectedVersion?: number;
      requestId?: string;
    },
  ): Promise<CaptainDecideInboxResponse> {
    return this.transport.request(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }

  learnProgress(
    itemId: string,
    input?: { scope?: 'matter' | 'global'; note?: string; expectedVersion?: number },
  ): Promise<CaptainLearnProgressResponse> {
    return this.transport.request(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/learn-progress`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(input ?? {}),
      },
    );
  }

  listTriagePolicies(options?: {
    captainId?: string;
  }): Promise<{ policies: CaptainTriagePolicy[] }> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(`/api/plugins/captain/policies${suffix}`);
  }

  deleteTriagePolicy(policyId: string): Promise<{ ok: true; deleted: boolean }> {
    return this.transport.request(`/api/plugins/captain/policies/${encodeURIComponent(policyId)}`, {
      method: 'DELETE',
    });
  }

  listMatterMemories(
    matterId: string,
    options?: { captainId?: string; includeInherited?: boolean },
  ): Promise<CaptainMatterMemoriesListResponse> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.includeInherited !== undefined) {
      qs.set('includeInherited', options.includeInherited ? '1' : '0');
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(
      `/api/plugins/captain/context/matters/${encodeURIComponent(matterId)}/memories${suffix}`,
    );
  }

  getMatterMemory(
    matterId: string,
    key: string,
    options?: { captainId?: string; includeInherited?: boolean },
  ): Promise<CaptainMatterMemoryDetail> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.includeInherited !== undefined) {
      qs.set('includeInherited', options.includeInherited ? '1' : '0');
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(
      `/api/plugins/captain/context/matters/${encodeURIComponent(matterId)}/memories/${encodeURIComponent(key)}${suffix}`,
    );
  }

  getDelegation(
    delegationId: string,
    options?: { captainId?: string },
  ): Promise<CaptainDelegationDetailResponse> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(
      `/api/plugins/captain/context/delegations/${encodeURIComponent(delegationId)}${suffix}`,
    );
  }

  getSessionTail(
    sessionId: string,
    options?: { captainId?: string; turns?: number },
  ): Promise<CaptainSessionTailResponse> {
    const qs = new URLSearchParams();
    if (options?.captainId) qs.set('captainId', options.captainId);
    if (options?.turns !== undefined) qs.set('turns', String(options.turns));
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return this.transport.request(
      `/api/plugins/captain/context/sessions/${encodeURIComponent(sessionId)}/tail${suffix}`,
    );
  }
}
