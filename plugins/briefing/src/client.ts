import type { PierClient } from '@ai-pier/sdk';
import type { Receipt } from '@ai-pier/core';
import type {
  BriefingAuditRecord,
  BriefingConfig,
  BriefingConfigPatch,
  BriefingItem,
  BriefingMemoryEntry,
  BriefingPriority,
  BriefingSource,
  BriefingStatusSnapshot,
} from './model.ts';
import type { DigestRunResult } from './digest-runner.ts';

export class BriefingClient {
  private readonly client: Pick<PierClient, 'requestJson'>;

  constructor(client: Pick<PierClient, 'requestJson'>) {
    this.client = client;
  }

  status(): Promise<BriefingStatusSnapshot> {
    return this.client.requestJson<BriefingStatusSnapshot>('/api/plugins/briefing/status');
  }

  listItems(query?: {
    status?: string;
    priority?: BriefingPriority;
    source?: BriefingSource;
    groupId?: string;
    sessionId?: string;
    limit?: number;
  }): Promise<{ items: BriefingItem[] }> {
    const params = new URLSearchParams();
    if (query?.status) params.set('status', query.status);
    if (query?.priority) params.set('priority', query.priority);
    if (query?.source) params.set('source', query.source);
    if (query?.groupId) params.set('groupId', query.groupId);
    if (query?.sessionId) params.set('sessionId', query.sessionId);
    if (query?.limit !== undefined) params.set('limit', String(query.limit));
    const qs = params.toString();
    return this.client.requestJson<{ items: BriefingItem[] }>(
      `/api/plugins/briefing/items${qs ? `?${qs}` : ''}`,
    );
  }

  upsertItem(input: {
    dedupeKey: string;
    sessionId: string;
    sessionTitle?: string;
    groupId?: string;
    groupTitle?: string;
    priority: BriefingPriority;
    reason?: string;
    title: string;
    summary: string;
    suggestedOptions?: string[];
    recommendedAction?: string;
  }): Promise<{ item: BriefingItem }> {
    return this.client.requestJson<{ item: BriefingItem }>('/api/plugins/briefing/items/upsert', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  replyItem(
    id: string,
    text: string,
    requestId?: string,
  ): Promise<{ item: BriefingItem; receipt: Receipt; requestId: string }> {
    return this.client.requestJson(`/api/plugins/briefing/items/${encodeURIComponent(id)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ text, ...(requestId && { requestId }) }),
    });
  }

  resolveItem(id: string, note?: string): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/resolve`,
      {
        method: 'POST',
        body: JSON.stringify(note ? { note } : {}),
      },
    );
  }

  snoozeItem(
    id: string,
    input: { minutes?: number; until?: string },
  ): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(`/api/plugins/briefing/items/${encodeURIComponent(id)}/snooze`, {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  dismissItem(id: string): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/dismiss`,
      {
        method: 'POST',
        body: JSON.stringify({}),
      },
    );
  }

  triggerDigest(force = true): Promise<DigestRunResult> {
    return this.client.requestJson<DigestRunResult>('/api/plugins/briefing/digest', {
      method: 'POST',
      body: JSON.stringify({ force }),
    });
  }

  coordinatorChat(
    text: string,
    requestId?: string,
  ): Promise<{ sessionId: string; receipt: Receipt; requestId: string }> {
    return this.client.requestJson('/api/plugins/briefing/coordinator/chat', {
      method: 'POST',
      body: JSON.stringify({ text, ...(requestId && { requestId }) }),
    });
  }

  createCoordinator(input: {
    agent: string;
    cwd: string;
    deviceId?: string;
    initialText?: string;
  }): Promise<{ config: BriefingConfig; receipt: Receipt; sessionId: string }> {
    return this.client.requestJson('/api/plugins/briefing/coordinator/create', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }

  getConfig(): Promise<{ config: BriefingConfig; defaultPromptTemplate: string }> {
    return this.client.requestJson('/api/plugins/briefing/config');
  }

  updateConfig(patch: BriefingConfigPatch): Promise<{ config: BriefingConfig }> {
    return this.client.requestJson('/api/plugins/briefing/config', {
      method: 'PATCH',
      body: JSON.stringify(patch),
    });
  }

  listMemories(): Promise<{ memories: BriefingMemoryEntry[] }> {
    return this.client.requestJson('/api/plugins/briefing/memories');
  }

  upsertMemory(
    key: string,
    input: { title: string; content: string; updatedBy?: string },
  ): Promise<{ memory: BriefingMemoryEntry }> {
    return this.client.requestJson(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, {
      method: 'PUT',
      body: JSON.stringify(input),
    });
  }

  deleteMemory(key: string): Promise<{ deleted: boolean }> {
    return this.client.requestJson(`/api/plugins/briefing/memories/${encodeURIComponent(key)}`, {
      method: 'DELETE',
    });
  }

  listAudits(limit = 50): Promise<{ audits: BriefingAuditRecord[] }> {
    return this.client.requestJson(
      `/api/plugins/briefing/audits?limit=${encodeURIComponent(String(limit))}`,
    );
  }

  recordAudit(input: {
    sessionId?: string;
    sessionTitle?: string;
    action: string;
    summary: string;
    requestId?: string;
  }): Promise<{ audit: BriefingAuditRecord }> {
    return this.client.requestJson('/api/plugins/briefing/audits', {
      method: 'POST',
      body: JSON.stringify(input),
    });
  }
}
