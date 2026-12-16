import type { Agent, ReplySettings, PierMcpAccess, Receipt } from '@ai-pier/core';
import type {
  AssignMatterSessionInput,
  CreateDelegationInput,
  CreateMatterInput,
  EffectiveMatterMemory,
  Matter,
  MatterContextFilter,
  MatterContextSnapshot,
  MatterDelegation,
  MatterMemoryEntry,
  MatterSessionBinding,
  MatterSessionIndexStatus,
  MatterWorkspaceSnapshot,
  UpdateDelegationInput,
  UpdateMatterInput,
  UpdateMatterSessionIndexInput,
  UpsertMatterMemoryInput,
} from './model.ts';
interface JsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}
export class MattersClient {
  private readonly api: JsonClient;
  constructor(api: JsonClient) {
    this.api = api;
  }
  mattersWorkspace(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterWorkspaceSnapshot>('/api/matters/workspace', options);
  }
  async listMatters(
    options: { parentId?: string | null; includeArchived?: boolean; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.parentId !== undefined) {
      params.set('parentId', options.parentId === null ? 'root' : options.parentId);
    }
    if (options.includeArchived) params.set('includeArchived', '1');
    const res = await this.api.requestJson<{ matters: Matter[] }>(
      '/api/matters' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
    return res.matters;
  }
  createMatter(input: CreateMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<Matter>('/api/matters', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  getMatter(
    matterId: string,
    options: MatterContextFilter & { sessionId?: string; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.sessionId) params.set('sessionId', options.sessionId);
    if (options.query) params.set('query', options.query);
    if (options.onlyActive) params.set('onlyActive', '1');
    if (options.includeDescendants) params.set('includeDescendants', '1');
    return this.api.requestJson<MatterContextSnapshot>(
      '/api/matters/' + encodeURIComponent(matterId) + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }
  updateMatterSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{
      binding: MatterSessionBinding;
      indexStatus: MatterSessionIndexStatus;
      dirty: boolean;
    }>('/api/matters/sessions/' + encodeURIComponent(sessionId) + '/index', {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  updateMatter(matterId: string, input: UpdateMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<Matter>('/api/matters/' + encodeURIComponent(matterId), {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  deleteMatter(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ deleted: boolean; matterId: string }>(
      '/api/matters/' + encodeURIComponent(matterId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  sessionMatterContext(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<
      ({ bound: true } & MatterContextSnapshot) | { bound: false; sessionId: string }
    >('/api/matters/sessions/' + encodeURIComponent(sessionId) + '/context', options);
  }
  assignSessionMatter(
    matterId: string,
    input: AssignMatterSessionInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterSessionBinding>(
      '/api/matters/' + encodeURIComponent(matterId) + '/sessions',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  unassignSessionMatter(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ unbound: boolean; sessionId: string }>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  getMatterMemory(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<EffectiveMatterMemory>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory',
      options,
    );
  }
  upsertMatterMemory(
    matterId: string,
    input: UpsertMatterMemoryInput,
    options: { signal?: AbortSignal } = {},
  ) {
    const { key, ...body } = input;
    return this.api.requestJson<MatterMemoryEntry>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
      {
        signal: options.signal,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    );
  }
  deleteMatterMemory(matterId: string, key: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ deleted: boolean; matterId: string; key: string }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  createDelegation(input: CreateDelegationInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterDelegation>('/api/matters/delegations', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  dispatchMatterSession(
    input: {
      matterId: string;
      supervisorSessionId?: string;
      agent?: Agent;
      cwd?: string;
      text: string;
      goal: string;
      acceptanceCriteria?: string;
      childRole?: 'member' | 'coordinator';
      deviceId?: string;
      settings?: ReplySettings;
      pierMcp?: PierMcpAccess;
      maxAutoRounds?: number;
      requestId?: string;
    },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{ receipt: Receipt; delegation?: MatterDelegation }>(
      '/api/matters/dispatch',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  updateDelegation(
    delegationId: string,
    input: UpdateDelegationInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterDelegation>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      {
        signal: options.signal,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  escalateDelegation(
    delegationId: string,
    input: { reason: string; options?: string[]; raisedBy?: string; toHuman?: boolean },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterDelegation>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/escalate',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  deleteDelegation(delegationId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ deleted: boolean; delegationId: string }>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
}
