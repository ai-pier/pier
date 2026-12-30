import type { Agent } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type {
  CaptainChoiceRecord,
  CaptainInboxItem,
  CaptainInstance,
  CaptainPolicyEntry,
  CaptainProjectionResponse,
  CaptainRouteRecord,
  CaptainStatusResponse,
} from '../model.ts';

export interface StartCaptainRequest {
  name?: string;
  agent?: Agent;
  provider?: string;
  model?: string;
  cwd?: string;
  prompt?: string;
  requestId?: string;
}

export interface StartCaptainApiResponse {
  captain: CaptainInstance;
  sessionId: string;
  generation: number;
  replayed: boolean;
}

export interface ResolveChoiceApiResponse {
  choice: CaptainChoiceRecord;
  route: CaptainRouteRecord;
}

export interface ReplyInboxApiResponse {
  item: CaptainInboxItem;
}

export class CaptainWebApi {
  private readonly client: PierSidePaneClient;

  constructor(client: PierSidePaneClient) {
    this.client = client;
  }

  getStatus(): Promise<CaptainStatusResponse> {
    return this.client.request<CaptainStatusResponse>('/api/plugins/captain/status');
  }

  listCaptains(): Promise<{ captains: CaptainInstance[]; defaultCaptainId?: string }> {
    return this.client.request<{ captains: CaptainInstance[]; defaultCaptainId?: string }>(
      '/api/plugins/captain/captains',
    );
  }

  startCaptain(body: StartCaptainRequest): Promise<StartCaptainApiResponse> {
    return this.client.request<StartCaptainApiResponse>('/api/plugins/captain/captains/start', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  }

  deleteCaptain(id: string): Promise<{ deleted: boolean }> {
    return this.client.request<{ deleted: boolean }>(
      `/api/plugins/captain/captains/${encodeURIComponent(id)}`,
      { method: 'DELETE' },
    );
  }

  updateExclusion(
    captainId: string,
    matterId: string,
    mode: 'mute' | 'unmute' | 'isolate' | 'unisolate',
  ): Promise<{ captain: CaptainInstance }> {
    return this.client.request<{ captain: CaptainInstance }>(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/exclusions`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ matterId, mode }),
      },
    );
  }

  listPolicies(captainId: string): Promise<{ policies: CaptainPolicyEntry[] }> {
    return this.client.request<{ policies: CaptainPolicyEntry[] }>(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies`,
    );
  }

  upsertPolicy(
    captainId: string,
    key: string,
    value: string,
  ): Promise<{ policy: CaptainPolicyEntry }> {
    return this.client.request<{ policy: CaptainPolicyEntry }>(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ value }),
      },
    );
  }

  deletePolicy(captainId: string, key: string): Promise<{ deleted: boolean }> {
    return this.client.request<{ deleted: boolean }>(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/policies/${encodeURIComponent(key)}`,
      { method: 'DELETE' },
    );
  }

  listRoutes(captainId?: string): Promise<{ routes: CaptainRouteRecord[] }> {
    const qs = captainId ? `?captainId=${encodeURIComponent(captainId)}&limit=50` : '?limit=50';
    return this.client.request<{ routes: CaptainRouteRecord[] }>(
      `/api/plugins/captain/routes${qs}`,
    );
  }

  listPendingChoices(captainId?: string): Promise<{ choices: CaptainChoiceRecord[] }> {
    const params = new URLSearchParams({ state: 'pending' });
    if (captainId) params.set('captainId', captainId);
    return this.client.request<{ choices: CaptainChoiceRecord[] }>(
      `/api/plugins/captain/choices?${params.toString()}`,
    );
  }

  resolveChoice(
    choiceId: string,
    optionId: string,
    expectedVersion: number,
  ): Promise<ResolveChoiceApiResponse> {
    return this.client.request<ResolveChoiceApiResponse>(
      `/api/plugins/captain/choices/${encodeURIComponent(choiceId)}/resolve`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ optionId, expectedVersion }),
      },
    );
  }

  listInbox(captainId?: string): Promise<{ items: CaptainInboxItem[] }> {
    const qs = captainId ? `?captainId=${encodeURIComponent(captainId)}&limit=100` : '?limit=100';
    return this.client.request<{ items: CaptainInboxItem[] }>(`/api/plugins/captain/inbox${qs}`);
  }

  replyInbox(
    itemId: string,
    text: string,
    expectedVersion: number,
    requestId: string,
  ): Promise<ReplyInboxApiResponse> {
    return this.client.request<ReplyInboxApiResponse>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/reply`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ text, expectedVersion, requestId }),
      },
    );
  }

  snoozeInbox(
    itemId: string,
    expectedVersion: number,
    durationMinutes = 30,
  ): Promise<{ item: CaptainInboxItem }> {
    return this.client.request<{ item: CaptainInboxItem }>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/snooze`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ durationMinutes, expectedVersion }),
      },
    );
  }

  dismissInbox(itemId: string, expectedVersion: number): Promise<{ item: CaptainInboxItem }> {
    return this.client.request<{ item: CaptainInboxItem }>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/dismiss`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ expectedVersion }),
      },
    );
  }

  getProjection(captainId?: string): Promise<CaptainProjectionResponse> {
    const qs = captainId ? `?captainId=${encodeURIComponent(captainId)}` : '';
    return this.client.request<CaptainProjectionResponse>(`/api/plugins/captain/projection${qs}`);
  }

  manageMatters(action: 'install' | 'enable'): Promise<Record<string, unknown>> {
    return this.client.request<Record<string, unknown>>(
      `/api/plugin-management/matters/${action}`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({}),
      },
    );
  }
}

export function generateClientUuid(): string {
  if (typeof globalThis.crypto?.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = Math.floor(Math.random() * 16);
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
