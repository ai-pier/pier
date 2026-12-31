import { wrapWriteTransportError } from '@ai-pier/sdk';
import type { WorktreeInfo } from './worktree.ts';
import type { DEFAULT_ROLE_PROMPTS } from './prompts.ts';
import type { Agent, Receipt, ReplyModels } from '@ai-pier/core';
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
import type { PresetList, PresetPreview, CustomInput, PreviewInput } from './dispatch-presets.ts';
interface JsonClient {
  readonly baseUrl?: string;
  requestJson<T>(path: string, init?: RequestInit): Promise<T>;
}
export class MattersClient {
  private readonly api: JsonClient;
  constructor(api: JsonClient) {
    this.api = api;
  }
  private json<T>(
    method: 'POST' | 'PUT' | 'PATCH',
    path: string,
    body: unknown,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.api.requestJson<T>(path, {
      ...(options.signal && { signal: options.signal }),
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  async listProjectRoots(matterId: string, options: { signal?: AbortSignal } = {}) {
    const response = await this.api.requestJson<{ roots: MatterProjectRoot[] }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/roots',
      options,
    );
    return response.roots;
  }
  addProjectRoot(matterId: string, path: string, options: { signal?: AbortSignal } = {}) {
    return this.json<MatterProjectRoot>(
      'POST',
      '/api/matters/' + encodeURIComponent(matterId) + '/roots',
      { path },
      options,
    );
  }
  removeProjectRoot(matterId: string, rootKey: string, options: { signal?: AbortSignal } = {}) {
    const path = `/api/matters/${encodeURIComponent(matterId)}/roots?rootKey=${encodeURIComponent(rootKey)}`;
    return this.api.requestJson<{ deleted: boolean }>(path, { ...options, method: 'DELETE' });
  }
  coordinatorGuidance() {
    return this.api.requestJson<{ instruction: string }>('/api/matters/intake/guidance');
  }
  intakeCandidates(
    intakeId: string,
    options: { signal?: AbortSignal; projectPaths?: string[] } = {},
  ) {
    const query = new URLSearchParams({ intakeId });
    for (const path of options.projectPaths ?? []) query.append('projectPaths', path);
    return this.api.requestJson<MatterIntakeCandidates>('/api/matters/intake/candidates?' + query, {
      signal: options.signal,
    });
  }
  routeIntake(
    intakeId: string,
    input: MatterIntakeRouteInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.json<MatterIntakeResult>(
      'POST',
      '/api/matters/intake/route',
      { ...input, intakeId },
      options,
    );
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
    return this.json<MatterIntakeRecord>(
      'POST',
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/apply',
      input,
      options,
    );
  }
  dismissIntake(
    sessionId: string,
    options: { signal?: AbortSignal; intakeId?: string; expectedVersion?: string } = {},
  ) {
    const { signal, ...ref } = options;
    return this.json<MatterIntakeRecord>(
      'POST',
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/dismiss',
      ref,
      { signal },
    );
  }
  undoIntake(
    sessionId: string,
    options: { signal?: AbortSignal; intakeId?: string; expectedVersion?: string } = {},
  ) {
    const { signal, ...ref } = options;
    return this.json<MatterIntakeRecord>(
      'POST',
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/intake/undo',
      ref,
      { signal },
    );
  }
  getPresetModels(agent: string, provider: string, deviceId: string, signal: AbortSignal) {
    const search = new URLSearchParams({ provider, deviceId });
    return this.api.requestJson<ReplyModels>(
      '/api/sources/' + encodeURIComponent(agent) + '/create-models?' + search,
      { signal },
    );
  }
  listDispatchPresets(
    deviceId?: string,
    options: { signal?: AbortSignal; providers?: Record<string, string> } = {},
  ) {
    const search = new URLSearchParams();
    if (deviceId) search.set('deviceId', deviceId);
    if (options.providers && Object.keys(options.providers).length)
      search.set('providers', JSON.stringify(options.providers));
    return this.api.requestJson<PresetList>(
      '/api/matters/dispatch-presets' + (search.size ? '?' + search : ''),
      { signal: options.signal },
    );
  }
  previewDispatchPreset(input: PreviewInput, options: { signal?: AbortSignal } = {}) {
    return this.json<
      PresetPreview & {
        current: PresetList['current'];
        version: string;
        currentEnabled: boolean;
        pilotEnabled: boolean;
      }
    >('POST', '/api/matters/dispatch-presets/preview', input, options);
  }
  applyDispatchPreset(input: PreviewInput & { token: string; confirm: true }) {
    return this.json<{ applied: boolean; settings: MatterExperimentalSettings }>(
      'POST',
      '/api/matters/dispatch-presets/apply',
      input,
    );
  }
  editDispatchPreset(input: CustomInput) {
    return this.json<{
      id: string;
      action: CustomInput['action'];
      settings?: MatterExperimentalSettings;
    }>('POST', '/api/matters/dispatch-presets/custom', input);
  }
  getExperimentalSettings(options: { signal?: AbortSignal } = {}) {
    return this.api.requestJson<
      MatterExperimentalSettings & { readonly defaultRolePrompts: typeof DEFAULT_ROLE_PROMPTS }
    >('/api/matters/settings', options);
  }
  updateExperimentalSettings(
    patch: Partial<MatterExperimentalSettings> & { expectedSettings?: MatterExperimentalSettings },
    options: { signal?: AbortSignal } = {},
  ) {
    return this.json<MatterExperimentalSettings>('PATCH', '/api/matters/settings', patch, options);
  }
  mattersWorkspace(options: { signal?: AbortSignal; compact?: boolean } = {}) {
    const path = options.compact ? '/api/matters/workspace?compact=1' : '/api/matters/workspace';
    return this.api.requestJson<MatterWorkspaceSnapshot>(path, { signal: options.signal });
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
    return this.json<Matter>('POST', '/api/matters', input, options);
  }
  bootstrapMatter(input: BootstrapMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.json<BootstrapMatterResult>('POST', '/api/matters/bootstrap', input, options);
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
    return this.json<{
      binding: MatterSessionBinding;
      indexStatus: MatterSessionIndexStatus;
      dirty: boolean;
    }>(
      'PATCH',
      '/api/matters/sessions/' + encodeURIComponent(sessionId) + '/index',
      input,
      options,
    );
  }
  updateMatter(matterId: string, input: UpdateMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.json<Matter>(
      'PATCH',
      '/api/matters/' + encodeURIComponent(matterId),
      input,
      options,
    );
  }
  async reorderMatters(matterIds: readonly string[], options: { signal?: AbortSignal } = {}) {
    const res = await this.json<{ matters: Matter[] }>(
      'PUT',
      '/api/matters/order',
      { matterIds: [...matterIds] },
      options,
    );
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
    return this.api.requestJson<{
      role: 'standalone' | 'member' | 'coordinator';
      delegated?: true;
      autoCoordinator?: true;
      focusMatterId?: string;
      linkedCount?: number;
    }>('/api/matters/sessions/' + encodeURIComponent(sessionId) + '/role', options);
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
    options: { cancelDelegations?: boolean; matterId?: string; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.matterId) params.set('matterId', options.matterId);
    if (options.cancelDelegations === false) params.set('cancelDelegations', '0');
    const query = params.size ? '?' + params : '';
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
    return this.json<{
      receipt: Receipt;
      delegation?: MatterDelegation;
      worktree?: WorktreeInfo;
      collisionWarning?: string;
    }>('POST', '/api/matters/dispatch', input, options).catch((error: unknown) =>
      wrapWriteTransportError(
        error,
        input.requestId,
        '未收到派发回执，请按操作标识核对会话与操作状态。',
        options.signal,
        this.api.baseUrl,
      ),
    );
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
    return this.json<MatterDelegation>(
      'POST',
      '/api/matters/delegations/' + encodeURIComponent(delegationId) + '/worktree/cleanup',
      { targetBranch: options.targetBranch },
      options,
    );
  }
  updateDelegation(
    delegationId: string,
    input: UpdateDelegationInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.json<MatterDelegation & { worktreePreserved?: boolean }>(
      'PATCH',
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      input,
      options,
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
  progress(matterId: string) {
    return this.api.requestJson<
      ReturnType<typeof import('./progress-verification.ts').progressDelta>
    >('/api/matters/' + encodeURIComponent(matterId) + '/progress');
  }

  submitDistillation(input: import('./tools-handover.ts').DistillSubmission) {
    return this.json<{ accepted: boolean }>(
      'POST',
      '/api/matters/' + encodeURIComponent(input.matterId) + '/distill',
      input,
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
    return this.json<ImportNativeGroupsResult>(
      'POST',
      '/api/plugins/matters/native-groups/import',
      input,
      options,
    );
  }
  learnMatterHabits(
    matterId: string,
    input: LearnMatterHabitsInput = {},
    options: { signal?: AbortSignal } = {},
  ) {
    return this.json<LearnMatterHabitsResult>(
      'POST',
      '/api/plugins/matters/' + encodeURIComponent(matterId) + '/learn-habits',
      input,
      options,
    );
  }
}
