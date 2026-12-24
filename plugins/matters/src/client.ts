import type { WorktreeInfo } from './worktree.ts';
import type { DEFAULT_ROLE_PROMPTS } from './prompts.ts';
import type { Agent, Receipt } from '@ai-pier/core';
import type { MatterContextPacks } from './context-pack.ts';
import type {
  AssignMatterSessionInput,
  AssignMatterSessionResult,
  BootstrapMatterInput,
  BootstrapMatterResult,
  CreateDelegationInput,
  CreateMatterInput,
  DelegationStatus,
  DispatchMatterInput,
  EffectiveMatterMemory,
  IssueMatterGrantInput,
  IssuedMatterGrant,
  Matter,
  MatterContextFilter,
  MatterContextSnapshot,
  MatterDelegation,
  MatterExperimentalSettings,
  MatterIntakeRecord,
  MatterIntakeCandidates,
  MatterIntakeRouteInput,
  MatterIntakeResult,
  MatterProjectRoot,
  MatterGrantSummary,
  MatterMemoryEntry,
  MatterSessionBinding,
  MatterSessionIndexStatus,
  MatterWorkspaceSnapshot,
  ResolveDelegationEscalationInput,
  UpdateDelegationInput,
  UpdateMatterInput,
  UpdateMatterSessionIndexInput,
  CreateMatterMemoryInput,
  UpsertMatterMemoryInput,
} from './model.ts';
import type { HandoverCoordinatorInput, HandoverCoordinatorResult } from './handover-types.ts';
import type { LearnMatterHabitsInput, LearnMatterHabitsResult } from './habit-learning.ts';
import type {
  ImportNativeGroupsInput,
  ImportNativeGroupsResult,
  NativeGroupsListResponse,
} from './native-groups.ts';
import type { MatterStarterTemplate } from './starter-templates.ts';
import type { AtomicUndoDeleteGuard } from './store-undo-delete.ts';
interface JsonClient {
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}
export class MattersClient {
  private readonly api: JsonClient;
  constructor(api: JsonClient) {
    this.api = api;
  }
  async listProjectRoots(matterId: string, options: { signal?: AbortSignal } = {}) {
    const response = await this.api.requestJson<{ roots: MatterProjectRoot[] }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/roots',
      options,
    );
    return response.roots;
  }
  addProjectRoot(matterId: string, path: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterProjectRoot>(
      '/api/matters/' + encodeURIComponent(matterId) + '/roots',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      },
    );
  }
  removeProjectRoot(matterId: string, rootKey: string, options: { signal?: AbortSignal } = {}) {
    const path = `/api/matters/${encodeURIComponent(matterId)}/roots?rootKey=${encodeURIComponent(rootKey)}`;
    return this.api.requestJson<{ deleted: boolean }>(path, { ...options, method: 'DELETE' });
  }
  intakeCandidates(intakeId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterIntakeCandidates>(
      '/api/matters/intake/candidates?intakeId=' + encodeURIComponent(intakeId),
      options,
    );
  }
  routeIntake(
    intakeId: string,
    input: MatterIntakeRouteInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterIntakeResult>('/api/matters/intake/route', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...input, intakeId }),
    });
  }
  getSessionIntake(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterIntakeRecord>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake',
      options,
    );
  }
  applyIntake(
    sessionId: string,
    input: MatterIntakeRouteInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterIntakeRecord>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/apply',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  dismissIntake(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterIntakeRecord>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/dismiss',
      { ...options, method: 'POST' },
    );
  }
  undoIntake(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterIntakeRecord>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/undo',
      { ...options, method: 'POST' },
    );
  }
  getExperimentalSettings(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<
      MatterExperimentalSettings & { readonly defaultRolePrompts: typeof DEFAULT_ROLE_PROMPTS }
    >('/api/matters/settings', options);
  }
  updateExperimentalSettings(
    patch: Partial<MatterExperimentalSettings>,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterExperimentalSettings>('/api/matters/settings', {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(patch),
    });
  }
  mattersWorkspace(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterWorkspaceSnapshot>('/api/matters/workspace', options);
  }
  async listTemplates(options: { signal?: AbortSignal } = {}): Promise<MatterStarterTemplate[]> {
    const res = await this.api.requestJson<{ templates: MatterStarterTemplate[] }>(
      '/api/matters/templates',
      options,
    );
    return res.templates;
  }
  async listActivePluginIds(options: { signal?: AbortSignal } = {}): Promise<string[]> {
    const res = await this.api.requestJson<Array<{ id?: unknown }>>('/api/plugins', options);
    if (!Array.isArray(res)) return [];
    return res
      .map((item) => (typeof item?.id === 'string' ? item.id.trim() : ''))
      .filter((id) => id.length > 0);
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
  bootstrapMatter(input: BootstrapMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<BootstrapMatterResult>('/api/matters/bootstrap', {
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
  async reorderMatters(matterIds: readonly string[], options: { signal?: AbortSignal } = {}) {
    const res = await this.api.requestJson<{ matters: Matter[] }>('/api/matters/order', {
      signal: options.signal,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matterIds: [...matterIds] }),
    });
    return res.matters;
  }
  deleteMatter(
    matterId: string,
    opts: Partial<AtomicUndoDeleteGuard> & { signal?: AbortSignal } = {},
  ) {
    const q = new URLSearchParams();
    if (opts.ifUnusedForSession) q.set('ifUnusedForSession', opts.ifUnusedForSession);
    if (opts.expectedUpdatedAt) q.set('expectedUpdatedAt', opts.expectedUpdatedAt);
    const suffix = q.size ? `?${q}` : '';
    return this.api.requestJson<{ deleted: boolean; matterId: string }>(
      `/api/matters/${encodeURIComponent(matterId)}${suffix}`,
      { signal: opts.signal, method: 'DELETE' },
    );
  }
  sessionMatterContext(
    sessionId: string,
    options: MatterContextFilter & { signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.query) params.set('query', options.query);
    if (options.onlyActive) params.set('onlyActive', '1');
    if (options.includeDescendants) params.set('includeDescendants', '1');
    return this.api.requestJson<
      ({ bound: true } & MatterContextSnapshot) | { bound: false; sessionId: string }
    >(
      '/api/matters/sessions/' +
        encodeURIComponent(sessionId) +
        '/context' +
        (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }
  sessionMatterRole(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<
      { role: 'standalone' } | { role: 'member' | 'coordinator'; delegated?: true }
    >('/api/matters/sessions/' + encodeURIComponent(sessionId) + '/role', options);
  }
  assignSessionMatter(
    matterId: string,
    input: AssignMatterSessionInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<AssignMatterSessionResult>(
      '/api/matters/' + encodeURIComponent(matterId) + '/sessions',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  issueMatterGrant(
    matterId: string,
    input: IssueMatterGrantInput = {},
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<IssuedMatterGrant>(
      '/api/matters/' + encodeURIComponent(matterId) + '/grants',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(input.mode !== undefined && { mode: input.mode }),
          ...(input.ttlSeconds !== undefined && { ttlSeconds: input.ttlSeconds }),
          ...(input.subject !== undefined && { subject: input.subject }),
        }),
      },
    );
  }
  listMatterGrants(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterGrantSummary[]>(
      '/api/matters/' + encodeURIComponent(matterId) + '/grants',
      options,
    );
  }
  revokeMatterGrant(matterId: string, grantId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ ok: true }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/grants/' + encodeURIComponent(grantId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  unassignSessionMatter(
    sessionId: string,
    options: { cancelDelegations?: boolean; signal?: AbortSignal } = {},
  ) {
    const query = options.cancelDelegations === false ? '?cancelDelegations=0' : '';
    return this.api.requestJson<{
      unbound: boolean;
      sessionId: string;
      cancelledDelegationIds: string[];
    }>('/api/matters/sessions/' + encodeURIComponent(sessionId) + query, {
      signal: options.signal,
      method: 'DELETE',
    });
  }
  getMatterMemory(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<EffectiveMatterMemory>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory',
      options,
    );
  }
  createMatterMemory(
    matterId: string,
    input: CreateMatterMemoryInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterMemoryEntry>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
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
  async listDelegations(
    options: {
      matterId?: string;
      status?: DelegationStatus | readonly DelegationStatus[];
      supervisorSessionId?: string;
      childSessionId?: string;
      onlyOpen?: boolean;
      signal?: AbortSignal;
    } = {},
  ) {
    const params = new URLSearchParams();
    if (options.matterId) params.set('matterId', options.matterId);
    if (options.status) {
      const list = Array.isArray(options.status) ? options.status : [options.status];
      if (list.length) params.set('status', list.join(','));
    }
    if (options.supervisorSessionId) params.set('supervisorSessionId', options.supervisorSessionId);
    if (options.childSessionId) params.set('childSessionId', options.childSessionId);
    if (options.onlyOpen) params.set('onlyOpen', '1');
    const res = await this.api.requestJson<{ delegations: MatterDelegation[] }>(
      '/api/matters/delegations' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
    return res.delegations;
  }
  createDelegation(input: CreateDelegationInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterDelegation>('/api/matters/delegations', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  dispatchMatterSession(input: DispatchMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      receipt: Receipt;
      delegation?: MatterDelegation;
      worktree?: WorktreeInfo;
      collisionWarning?: string;
    }>('/api/matters/dispatch', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  cancelDelegation(delegationId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterDelegation & { worktreePreserved?: boolean }>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/cancel',
      { method: 'POST', signal: options.signal },
    );
  }
  cleanupDelegationWorktree(
    delegationId: string,
    options: { targetBranch?: string; signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterDelegation>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/worktree/cleanup',
      {
        method: 'POST',
        signal: options.signal,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetBranch: options.targetBranch }),
      },
    );
  }
  updateDelegation(
    delegationId: string,
    input: UpdateDelegationInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<MatterDelegation & { worktreePreserved?: boolean }>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      {
        signal: options.signal,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  takeoverDelegation(delegationId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterDelegation>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/takeover',
      { method: 'POST', signal: options.signal },
    );
  }
  resumeDelegation(delegationId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<MatterDelegation>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/resume',
      { method: 'POST', signal: options.signal },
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
  resolveDelegationEscalation(
    delegationId: string,
    input: ResolveDelegationEscalationInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{
      delegation: MatterDelegation;
      receipt?: Receipt;
      duplicate?: boolean;
    }>('/api/matters/delegations/' + encodeURIComponent(delegationId) + '/resolve', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  deleteDelegation(delegationId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{ deleted: boolean; delegationId: string }>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  handoverCoordinator(
    matterId: string,
    input: HandoverCoordinatorInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<HandoverCoordinatorResult>(
      '/api/matters/' + encodeURIComponent(matterId) + '/handover',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  getContextPacks(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      matterId: string;
      contextPacks: MatterContextPacks;
      inherited: Array<{
        matterId: string;
        matterTitle: string;
        contextPacks: MatterContextPacks;
      }>;
    }>('/api/matters/' + encodeURIComponent(matterId) + '/context-packs', options);
  }
  setContextPack(
    matterId: string,
    role: string,
    content: string,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<{
      matterId: string;
      role: string;
      content: string;
      contextPacks: MatterContextPacks;
    }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/context-packs/' + encodeURIComponent(role),
      {
        signal: options.signal,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ content }),
      },
    );
  }
  deleteContextPack(matterId: string, role: string, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<{
      deleted: boolean;
      matterId: string;
      role: string;
      contextPacks: MatterContextPacks;
    }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/context-packs/' + encodeURIComponent(role),
      {
        signal: options.signal,
        method: 'DELETE',
      },
    );
  }
  listNativeGroups(
    options: { includeDirectories?: boolean; agent?: Agent; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.includeDirectories) params.set('includeDirectories', '1');
    if (options.agent) params.set('agent', options.agent);
    return this.api.requestJson<NativeGroupsListResponse>(
      '/api/plugins/matters/native-groups' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }
  importNativeGroups(input: ImportNativeGroupsInput, options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<ImportNativeGroupsResult>(
      '/api/plugins/matters/native-groups/import',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  learnMatterHabits(
    matterId: string,
    input: LearnMatterHabitsInput = {},
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<LearnMatterHabitsResult>(
      '/api/plugins/matters/' + encodeURIComponent(matterId) + '/learn-habits',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
}
