import type { Agent } from '@ai-pier/core';
import type { PierSidePaneClient } from '@ai-pier/core/plugin';
import type {
  CaptainBootstrapResponse,
  CaptainChoiceRecord,
  CaptainDecideInboxResponse,
  CaptainInstance,
  CaptainLearnProgressResponse,
  CaptainRouteRecord,
  CaptainStatusResponse,
  CaptainTriagePolicy,
} from '../model.ts';

import type {
  CaptainSelfHandoverInput,
  CaptainSelfHandoverResult,
} from '../schemas-self-handover.ts';

export type HandoverCaptainRequest = CaptainSelfHandoverInput;
export type HandoverCaptainApiResponse = CaptainSelfHandoverResult;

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

export interface DecideInboxRequest {
  optionId?: string;
  replyText?: string;
  delegateToCaptain?: boolean;
  expectedVersion?: number;
  requestId?: string;
}

export interface LearnProgressRequest {
  scope?: 'matter' | 'global';
  note?: string;
  expectedVersion?: number;
}

export class CaptainWebApi {
  private readonly client: PierSidePaneClient;

  constructor(client: PierSidePaneClient) {
    this.client = client;
  }

  /**
   * Single aggregated bootstrap endpoint backed by ETag / 304 caching in PierTransport.
   */
  getBootstrap(options?: {
    captainId?: string;
    digestSince?: string;
    digestLimit?: number;
  }): Promise<CaptainBootstrapResponse> {
    const params = new URLSearchParams();
    if (options?.captainId) params.set('captainId', options.captainId);
    params.set('digestSince', options?.digestSince ?? getLocalStartOfDayIso());
    if (options?.digestLimit !== undefined) {
      params.set('digestLimit', String(options.digestLimit));
    }
    const qs = params.toString() ? `?${params.toString()}` : '';
    return this.client.request<CaptainBootstrapResponse>(`/api/plugins/captain/bootstrap${qs}`);
  }

  getStatus(): Promise<CaptainStatusResponse> {
    return this.client.request<CaptainStatusResponse>('/api/plugins/captain/status');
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

  handoverCaptain(
    captainId: string,
    body: HandoverCaptainRequest = {},
  ): Promise<HandoverCaptainApiResponse> {
    return this.client.request<HandoverCaptainApiResponse>(
      `/api/plugins/captain/captains/${encodeURIComponent(captainId)}/handover`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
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

  setStandaloneWatch(
    captainId: string,
    enabled: boolean,
  ): Promise<{ ok: true; watchStandaloneSessions: boolean }> {
    return this.client.request<{ ok: true; watchStandaloneSessions: boolean }>(
      '/api/plugins/captain/ops/standalone-watch',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ captainId, enabled }),
      },
    );
  }

  updateSessionMute(
    captainId: string,
    sessionId: string,
    mode: 'mute' | 'unmute',
  ): Promise<{ ok: true; muted: boolean; excludeSessionIds: string[] }> {
    return this.client.request<{ ok: true; muted: boolean; excludeSessionIds: string[] }>(
      '/api/plugins/captain/ops/mute-session',
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ captainId, sessionId, mode }),
      },
    );
  }

  decideInbox(itemId: string, body: DecideInboxRequest): Promise<CaptainDecideInboxResponse> {
    return this.client.request<CaptainDecideInboxResponse>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/decide`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }

  dismissInbox(
    itemId: string,
    body: { expectedVersion?: number; reason?: string } = {},
  ): Promise<{ item: unknown }> {
    return this.client.request<{ item: unknown }>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/dismiss`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }

  learnProgress(
    itemId: string,
    body: LearnProgressRequest = { scope: 'matter' },
  ): Promise<CaptainLearnProgressResponse> {
    return this.client.request<CaptainLearnProgressResponse>(
      `/api/plugins/captain/inbox/${encodeURIComponent(itemId)}/learn-progress`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }

  listTriagePolicies(captainId?: string): Promise<{ policies: CaptainTriagePolicy[] }> {
    const qs = captainId ? `?captainId=${encodeURIComponent(captainId)}` : '';
    return this.client.request<{ policies: CaptainTriagePolicy[] }>(
      `/api/plugins/captain/policies${qs}`,
    );
  }

  deleteTriagePolicy(policyId: string): Promise<{ ok: true; deleted: boolean }> {
    return this.client.request<{ ok: true; deleted: boolean }>(
      `/api/plugins/captain/policies/${encodeURIComponent(policyId)}`,
      { method: 'DELETE' },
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

export function getLocalStartOfDayIso(now = new Date()): string {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0).toISOString();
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
