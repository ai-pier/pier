import type { PierClient } from '@ai-pier/sdk';
import type { Receipt } from '@ai-pier/core';
import type {
  BriefingAuditRecord,
  BriefingBucket,
  BriefingConfig,
  BriefingConfigPatch,
  BriefingCoordinator,
  BriefingCoordinatorCreateInput,
  BriefingCoordinatorPatch,
  BriefingItem,
  BriefingMemoryEntry,
  BriefingOnboardingHint,
  BriefingPriority,
  BriefingSource,
  BriefingStatusSnapshot,
  InboxFilterRule,
  InboxFilterRuleCreateInput,
  InboxFilterRulePatch,
  InboxRuleEvaluation,
  InboxRuleExplainRequest,
  TriageBatchPayload,
} from './model.ts';
import type { DigestRunResult } from './digest-runner.ts';

function jsonInit(method: 'POST' | 'PATCH' | 'PUT', payload: unknown): RequestInit {
  return {
    method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  };
}

export class BriefingClient {
  private readonly client: Pick<PierClient, 'requestJson'>;

  constructor(client: Pick<PierClient, 'requestJson'>) {
    this.client = client;
  }

  status(coordinatorId?: string): Promise<BriefingStatusSnapshot> {
    const qs = coordinatorId ? `?coordinatorId=${encodeURIComponent(coordinatorId)}` : '';
    return this.client.requestJson<BriefingStatusSnapshot>(`/api/plugins/briefing/status${qs}`);
  }

  listCoordinators(): Promise<{ coordinators: BriefingCoordinator[] }> {
    return this.client.requestJson('/api/plugins/briefing/coordinators');
  }

  getCoordinator(id: string): Promise<{ coordinator: BriefingCoordinator }> {
    return this.client.requestJson(`/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`);
  }

  createCoordinatorInstance(
    input: BriefingCoordinatorCreateInput,
  ): Promise<{ coordinator: BriefingCoordinator }> {
    return this.client.requestJson('/api/plugins/briefing/coordinators', jsonInit('POST', input));
  }

  updateCoordinatorInstance(
    id: string,
    patch: BriefingCoordinatorPatch,
  ): Promise<{ coordinator: BriefingCoordinator }> {
    return this.client.requestJson(
      `/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`,
      jsonInit('PATCH', patch),
    );
  }

  deleteCoordinatorInstance(id: string): Promise<{ deleted: boolean }> {
    return this.client.requestJson(`/api/plugins/briefing/coordinators/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  listRules(): Promise<{ rules: InboxFilterRule[] }> {
    return this.client.requestJson('/api/plugins/briefing/rules');
  }

  createRule(input: InboxFilterRuleCreateInput): Promise<{ rule: InboxFilterRule }> {
    return this.client.requestJson('/api/plugins/briefing/rules', jsonInit('POST', input));
  }

  updateRule(id: string, patch: InboxFilterRulePatch): Promise<{ rule: InboxFilterRule }> {
    return this.client.requestJson(
      `/api/plugins/briefing/rules/${encodeURIComponent(id)}`,
      jsonInit('PATCH', patch),
    );
  }

  deleteRule(id: string): Promise<{ deleted: boolean }> {
    return this.client.requestJson(`/api/plugins/briefing/rules/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    });
  }

  explainRule(input: InboxRuleExplainRequest): Promise<{ evaluation: InboxRuleEvaluation }> {
    return this.client.requestJson('/api/plugins/briefing/rules/explain', jsonInit('POST', input));
  }

  flushTriage(
    coordinatorId?: string,
  ): Promise<{ started: boolean; ok: boolean; coordinatorId?: string; error?: string }> {
    return this.client.requestJson(
      '/api/plugins/briefing/triage/flush',
      jsonInit('POST', coordinatorId ? { coordinatorId } : {}),
    );
  }

  applyTriage(
    payload: TriageBatchPayload,
  ): Promise<{ appliedCount: number; autoHandledCount: number; skippedIds: string[] }> {
    return this.client.requestJson('/api/plugins/briefing/triage/apply', jsonInit('POST', payload));
  }

  retryTriage(itemId: string): Promise<{ ok: boolean }> {
    return this.client.requestJson(
      `/api/plugins/briefing/triage/retry/${encodeURIComponent(itemId)}`,
      jsonInit('POST', {}),
    );
  }

  dismissOnboardingHint(): Promise<{ onboardingHint: BriefingOnboardingHint }> {
    return this.client.requestJson(
      '/api/plugins/briefing/onboarding/dismiss',
      jsonInit('POST', {}),
    );
  }

  activateOverview(): Promise<BriefingStatusSnapshot> {
    return this.client.requestJson(
      '/api/plugins/briefing/onboarding/activate',
      jsonInit('POST', {}),
    );
  }

  setOverviewVisibility(enabled: boolean): Promise<BriefingStatusSnapshot> {
    return this.client.requestJson(
      '/api/plugins/briefing/onboarding/visibility',
      jsonInit('POST', { enabled }),
    );
  }

  resetOnboardingHint(): Promise<{ onboardingHint: BriefingOnboardingHint }> {
    return this.client.requestJson(
      '/api/plugins/briefing/onboarding/reset-hint',
      jsonInit('POST', {}),
    );
  }

  listItems(query?: {
    coordinatorId?: string;
    bucket?: string;
    status?: string;
    priority?: BriefingPriority;
    source?: BriefingSource;
    groupId?: string;
    sessionId?: string;
    limit?: number;
  }): Promise<{ items: BriefingItem[] }> {
    const params = new URLSearchParams();
    if (query?.coordinatorId) params.set('coordinatorId', query.coordinatorId);
    if (query?.bucket) params.set('bucket', query.bucket);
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
    coordinatorId?: string;
    dedupeKey: string;
    sessionId: string;
    sessionTitle?: string;
    groupId?: string;
    groupTitle?: string;
    bucket?: BriefingBucket;
    priority: BriefingPriority;
    reason?: string;
    title: string;
    summary: string;
    suggestedOptions?: string[];
    recommendedAction?: string;
  }): Promise<{ item: BriefingItem }> {
    return this.client.requestJson<{ item: BriefingItem }>(
      '/api/plugins/briefing/items/upsert',
      jsonInit('POST', input),
    );
  }

  updateItemBucket(
    id: string,
    bucket: BriefingBucket,
    reason?: string,
  ): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/bucket`,
      jsonInit('PATCH', { bucket, ...(reason !== undefined && { reason }) }),
    );
  }

  markReviewDone(coordinatorId?: string): Promise<{ updated: number }> {
    return this.client.requestJson(
      '/api/plugins/briefing/items/mark-review-done',
      jsonInit('POST', coordinatorId ? { coordinatorId } : {}),
    );
  }

  replyItem(
    id: string,
    text: string,
    requestId?: string,
  ): Promise<{ item: BriefingItem; receipt: Receipt; requestId: string }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/reply`,
      jsonInit('POST', { text, ...(requestId && { requestId }) }),
    );
  }

  resolveItem(id: string, note?: string): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/resolve`,
      jsonInit('POST', note ? { note } : {}),
    );
  }

  snoozeItem(
    id: string,
    input: { minutes?: number; until?: string },
  ): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/snooze`,
      jsonInit('POST', input),
    );
  }

  dismissItem(id: string): Promise<{ item: BriefingItem }> {
    return this.client.requestJson(
      `/api/plugins/briefing/items/${encodeURIComponent(id)}/dismiss`,
      jsonInit('POST', {}),
    );
  }

  triggerDigest(force = true, coordinatorId?: string): Promise<DigestRunResult> {
    return this.client.requestJson<DigestRunResult>(
      '/api/plugins/briefing/digest',
      jsonInit('POST', { force, ...(coordinatorId && { coordinatorId }) }),
    );
  }

  coordinatorChat(
    text: string,
    options?: { requestId?: string; coordinatorId?: string },
  ): Promise<{ coordinatorId: string; sessionId: string; receipt: Receipt; requestId: string }> {
    return this.client.requestJson(
      '/api/plugins/briefing/coordinator/chat',
      jsonInit('POST', {
        text,
        ...(options?.requestId && { requestId: options.requestId }),
        ...(options?.coordinatorId && { coordinatorId: options.coordinatorId }),
      }),
    );
  }

  createCoordinator(input: {
    coordinatorId?: string;
    agent: string;
    cwd: string;
    deviceId?: string;
    initialText?: string;
  }): Promise<{
    coordinator: BriefingCoordinator;
    config: BriefingConfig;
    receipt: Receipt;
    sessionId: string;
  }> {
    return this.client.requestJson(
      '/api/plugins/briefing/coordinator/create',
      jsonInit('POST', input),
    );
  }

  getConfig(
    coordinatorId?: string,
  ): Promise<{ config: BriefingConfig; defaultPromptTemplate: string }> {
    const qs = coordinatorId ? `?coordinatorId=${encodeURIComponent(coordinatorId)}` : '';
    return this.client.requestJson(`/api/plugins/briefing/config${qs}`);
  }

  updateConfig(patch: BriefingConfigPatch): Promise<{ config: BriefingConfig }> {
    return this.client.requestJson('/api/plugins/briefing/config', jsonInit('PATCH', patch));
  }

  listMemories(coordinatorId?: string): Promise<{ memories: BriefingMemoryEntry[] }> {
    const qs = coordinatorId ? `?coordinatorId=${encodeURIComponent(coordinatorId)}` : '';
    return this.client.requestJson(`/api/plugins/briefing/memories${qs}`);
  }

  upsertMemory(
    key: string,
    input: { coordinatorId?: string; title: string; content: string; updatedBy?: string },
  ): Promise<{ memory: BriefingMemoryEntry }> {
    return this.client.requestJson(
      `/api/plugins/briefing/memories/${encodeURIComponent(key)}`,
      jsonInit('PUT', input),
    );
  }

  deleteMemory(key: string, coordinatorId?: string): Promise<{ deleted: boolean }> {
    const qs = coordinatorId ? `?coordinatorId=${encodeURIComponent(coordinatorId)}` : '';
    return this.client.requestJson(
      `/api/plugins/briefing/memories/${encodeURIComponent(key)}${qs}`,
      { method: 'DELETE' },
    );
  }

  listAudits(limit = 50, coordinatorId?: string): Promise<{ audits: BriefingAuditRecord[] }> {
    const params = new URLSearchParams({ limit: String(limit) });
    if (coordinatorId) params.set('coordinatorId', coordinatorId);
    return this.client.requestJson(`/api/plugins/briefing/audits?${params.toString()}`);
  }

  recordAudit(input: {
    coordinatorId?: string;
    sessionId?: string;
    sessionTitle?: string;
    action: string;
    summary: string;
    requestId?: string;
  }): Promise<{ audit: BriefingAuditRecord }> {
    return this.client.requestJson('/api/plugins/briefing/audits', jsonInit('POST', input));
  }
}
