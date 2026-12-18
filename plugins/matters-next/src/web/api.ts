import type { ReplyModel, ReplyModels } from '@ai-pier/core';
import type { PierWebPluginHost } from '@ai-pier/core/plugin';
import type { ColdStartLocale } from '../cold-start.ts';
import type { IntakeRecord, ProjectRoot } from '../grouping.ts';
import type {
  Assignment,
  Binding,
  Creation,
  Delegation,
  DispatchMode,
  Matter,
  MatterSettings,
  Note,
  Review,
  ReviewRecord,
  Route,
} from '../model.ts';

export type {
  Assignment,
  Binding,
  Creation,
  Delegation,
  DispatchMode,
  Matter,
  MatterSettings,
  Note,
  ReplyModel,
  ReplyModels,
  Review,
  ReviewRecord,
  IntakeRecord,
  ProjectRoot,
  Route,
};

export type ReviewFinding = NonNullable<Review['findings']>[number];

export interface WorkspaceSnapshot {
  matters: Matter[];
  bindings: Binding[];
  delegations: Delegation[];
  intakes: IntakeRecord[];
}

export interface MemoryEntry {
  matterId: string;
  key: string;
  title: string;
  content: string;
  updatedBy?: string;
  updatedAt: string;
}

export interface MatterMemoryResponse {
  matterId: string;
  own: MemoryEntry[];
  ancestors: Array<{ matterId: string; matterTitle: string; entries: MemoryEntry[] }>;
}

export interface DelegationDetailResponse {
  delegation: Delegation;
  reviews: ReviewRecord[];
}

export interface BootstrapInput {
  title: string;
  summary?: string;
  parentId?: string | null;
  coordinatorSessionId?: string;
  initialMemory?: { key?: string; title?: string; content: string };
  agent?: string;
  cwd?: string;
  prompt?: string;
  launchCoordinator?: boolean;
  locale?: ColdStartLocale;
  requestId?: string;
}

export interface BootstrapResponse {
  matter: Matter;
  memory?: MemoryEntry;
  binding?: Binding;
  coordinatorSessionId?: string;
}

const API_BASE = '/api/matters-next';

export function formatError(err: unknown, isEn: boolean): string {
  if (err instanceof Error && err.message.trim()) {
    return err.message.trim().split(/\r?\n/)[0].slice(0, 180);
  }
  if (typeof err === 'string' && err.trim()) return err.trim().slice(0, 180);
  return isEn ? 'Request failed. Please try again.' : '操作失败，请重试。';
}

export function deriveGoalFromText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>*\-\s]+/, '').trim())
    .find(Boolean);
  if (!firstLine) return '';
  const sentence = firstLine.split(/[。！？!?]/)[0]?.trim() || firstLine;
  return sentence.slice(0, 160);
}

export function isOpenDelegation(d: Delegation | undefined): boolean {
  return Boolean(d && d.status !== 'completed' && d.status !== 'cancelled');
}

export function isUrgentDelegation(d: Delegation | undefined): boolean {
  return Boolean(d && (d.status === 'needs-human' || d.status === 'waiting-approval'));
}

export function extractCreationPayload(
  pluginData: Record<string, unknown> | undefined,
): Partial<Creation> | undefined {
  const raw = pluginData?.['matters-next'];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.matterId !== 'string' || !obj.matterId.trim()) return undefined;
  return {
    matterId: obj.matterId,
    role: obj.role === 'coordinator' || obj.role === 'member' ? obj.role : undefined,
    contextMode:
      obj.contextMode === 'organize' || obj.contextMode === 'collaborate'
        ? obj.contextMode
        : undefined,
    supervisorSessionId:
      typeof obj.supervisorSessionId === 'string' && obj.supervisorSessionId.trim()
        ? obj.supervisorSessionId
        : undefined,
    goal: typeof obj.goal === 'string' && obj.goal.trim() ? obj.goal : undefined,
    acceptanceCriteria:
      typeof obj.acceptanceCriteria === 'string' && obj.acceptanceCriteria.trim()
        ? obj.acceptanceCriteria
        : undefined,
    maxAutoRounds: typeof obj.maxAutoRounds === 'number' ? obj.maxAutoRounds : undefined,
  };
}

export function createMattersApi(host: PierWebPluginHost) {
  function json<T>(path: string, method: string, body?: unknown): Promise<T> {
    return host.request<T>(API_BASE + path, {
      method,
      ...(body !== undefined && {
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      }),
    });
  }

  return {
    workspace: () => host.request<WorkspaceSnapshot>(API_BASE + '/workspace'),
    settings: () => host.request<MatterSettings>(API_BASE + '/settings'),
    updateSettings: (patch: Partial<MatterSettings>) =>
      json<MatterSettings>('/settings', 'PATCH', patch),
    createModels: (agent: string, signal?: AbortSignal) =>
      host.request<ReplyModels>(
        '/api/sources/' + encodeURIComponent(agent) + '/create-models',
        signal ? { signal } : undefined,
      ),
    createMatter: (input: { title: string; summary?: string; parentId?: string | null }) =>
      json<{ matter: Matter }>('/matters', 'POST', input),
    updateMatter: (
      id: string,
      patch: {
        title?: string;
        summary?: string;
        parentId?: string | null;
        status?: 'active' | 'archived';
      },
    ) => json<{ matter: Matter }>('/matters/' + encodeURIComponent(id), 'PATCH', patch),
    deleteMatter: (id: string) =>
      json<{ deleted: boolean }>('/matters/' + encodeURIComponent(id), 'DELETE'),
    roots: (id: string, change?: { path: string } | { rootKey: string }) =>
      json<{ roots: ProjectRoot[] }>(
        '/matters/' + encodeURIComponent(id) + '/roots',
        !change ? 'GET' : 'path' in change ? 'POST' : 'DELETE',
        change,
      ),
    intake: (sessionId: string, action: 'undo' | 'dismiss' | 'apply', input?: Route) =>
      json('/sessions/' + encodeURIComponent(sessionId) + '/intake/' + action, 'POST', input ?? {}),
    bootstrap: (input: BootstrapInput) => json<BootstrapResponse>('/bootstrap', 'POST', input),
    memory: (matterId: string) =>
      host.request<MatterMemoryResponse>(
        API_BASE + '/matters/' + encodeURIComponent(matterId) + '/memory',
      ),
    upsertMemory: (matterId: string, key: string, input: { title: string; content: string }) =>
      json<{ memory: MemoryEntry }>(
        '/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
        'PUT',
        input,
      ),
    deleteMemory: (matterId: string, key: string) =>
      json<{ deleted: boolean }>(
        '/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
        'DELETE',
      ),
    assignSession: (sessionId: string, input: Assignment) =>
      json<{ binding: Binding }>(
        '/sessions/' + encodeURIComponent(sessionId) + '/assign',
        'POST',
        input,
      ),
    unassignSession: (sessionId: string) =>
      json<{ deleted: boolean }>(
        '/sessions/' + encodeURIComponent(sessionId) + '/assign',
        'DELETE',
      ),
    noteSession: (sessionId: string, patch: Note) =>
      json<{ binding: Binding }>(
        '/sessions/' + encodeURIComponent(sessionId) + '/note',
        'PATCH',
        patch,
      ),
    delegationDetail: (id: string) =>
      host.request<DelegationDetailResponse>(API_BASE + '/delegations/' + encodeURIComponent(id)),
    takeover: (id: string) =>
      json<{ delegation: Delegation }>(
        '/delegations/' + encodeURIComponent(id) + '/takeover',
        'POST',
        {},
      ),
    resume: (id: string) =>
      json<{ delegation: Delegation }>(
        '/delegations/' + encodeURIComponent(id) + '/resume',
        'POST',
        {},
      ),
    cancel: (id: string) =>
      json<{ delegation: Delegation; worktreePreserved?: boolean }>(
        '/delegations/' + encodeURIComponent(id) + '/cancel',
        'POST',
        {},
      ),
    cleanupWorktree: (id: string, targetBranch?: string) =>
      json<{ delegation: Delegation; worktreePreserved: boolean }>(
        '/delegations/' + encodeURIComponent(id) + '/worktree/cleanup',
        'POST',
        targetBranch ? { targetBranch } : {},
      ),
  };
}

export type MattersApi = ReturnType<typeof createMattersApi>;
