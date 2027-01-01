import type { PierPluginSummary, PluginAgentToolDescriptor } from '@ai-pier/core/plugin';
import { openPierEventStream } from './sse-stream.ts';
import type {
  CollaborationFilter,
  SessionMatches,
  SessionSearchScope,
  WorkspaceDeviceInventory,
  WorkspaceDiscovery,
  WorkspaceSessionMatches,
} from '@ai-pier/core/agent-view';
import type { Agent, PierEvent } from '@ai-pier/core';
import type {
  AttentionDismissalsSnapshot,
  AttentionSnapshot,
  CreateCatalogSnapshot,
  CatalogDeltaResponse,
  CatalogFullSyncResponse,
  CatalogProjection,
  DaemonStatus,
  PierMcpAccess,
  PrincipalStateSnapshot,
  DirectoryListing,
  ProbeProviderDraftInput,
  ProviderDefaults,
  ProviderExtensionRecommendationGroup,
  ProviderProbeResult,
  ProviderProfile,
  ProviderWireApi,
  Receipt,
  ReplyModels,
  ReplySettings,
  RuntimeBrokerReloadResult,
  RuntimeBrokerStatusSummary,
  RuntimeSource,
  PermissionMode,
  SessionList,
  UpsertProviderInput,
} from '@ai-pier/core';
import { PierClientError, wrapWriteTransportError } from './transport.ts';
import {
  markSessionsReadRequest,
  readPrincipalStateRequest,
  readSessionReadCursorsRequest,
  type MarkSessionsReadOptions,
} from './hud-client.ts';
import {
  readCapabilityOverviewRequest,
  readChannelOverviewRequest,
  readExtensionSummariesRequest,
  readScheduleOverviewRequest,
  readUsageOverviewRequest,
} from './capabilities-client.ts';
import { WorkspaceDeviceClient } from './workspace-device-client.ts';
import {
  uploadAttachmentRequest,
  uploadSessionAttachmentRequest,
  type AttachmentUploadSource,
  type UploadAttachmentOptions,
  type UploadGlobalAttachmentOptions,
} from './attachments.ts';
import type { CreateWorkspaceSessionInput } from './workspace-session-types.ts';
import type {
  ConversationRead,
  PierHealth,
  PierSubscriptionOptions,
  WorkspaceAccessInfo,
  WorkspaceSearchOptions,
} from './workspace-types.ts';
export type * from './workspace-types.ts';

type AgentTool =
  | 'workspace_devices'
  | 'workspace_session_create'
  | 'sessions_find'
  | 'session_read'
  | 'session_wait'
  | 'session_send'
  | 'session_fork'
  | 'providers_list'
  | 'provider_models'
  | 'provider_probe'
  | 'provider_upsert'
  | 'provider_remove'
  | 'session_shares_list'
  | 'session_share_create'
  | 'session_share_revoke'
  | 'operation_get'
  | 'route_recommend'
  | 'route_preference_list'
  | 'route_preference_set'
  | 'route_preference_delete'
  | 'route_preference_reset';

export class WorkspaceClient extends WorkspaceDeviceClient {
  private catalog?: { etag: string; data: SessionList };
  private catalogWithHidden?: { etag: string; data: SessionList };
  private catalogRequest = 0;
  private catalogReceived = 0;
  private catalogWithHiddenReceived = 0;
  plugins(options: { signal?: AbortSignal } = {}) {
    return this.request<PierPluginSummary[]>('/api/plugins', options);
  }
  /** Read durable per-principal session read cursors for HUD unread state. */
  readSessionReadCursors(options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {}) {
    return readSessionReadCursorsRequest((path, init) => this.request(path, init), options);
  }
  /** Persist monotonic session read cursors for one or more sessions. */
  markSessionsRead(sessionIds: readonly string[], options: MarkSessionsReadOptions = {}) {
    return markSessionsReadRequest((path, init) => this.request(path, init), sessionIds, options);
  }
  /** Read authoritative per-principal read cursors and attention dismissals in one round-trip. */
  readPrincipalState(options: { signal?: AbortSignal } = {}): Promise<PrincipalStateSnapshot> {
    return readPrincipalStateRequest((path, init) => this.request(path, init), options);
  }
  /** Read unified capability availability and sanitized enabled extension metadata. */
  readCapabilityOverview(options: { signal?: AbortSignal } = {}) {
    return readCapabilityOverviewRequest((path, init) => this.request(path, init), options);
  }
  /** Read sanitized read-only schedule overview projection and provider availability metadata. */
  readScheduleOverview(options: { signal?: AbortSignal } = {}) {
    return readScheduleOverviewRequest((path, init) => this.request(path, init), options);
  }
  /** Read sanitized read-only external channel overview projection and provider availability metadata. */
  readChannelOverview(options: { signal?: AbortSignal } = {}) {
    return readChannelOverviewRequest((path, init) => this.request(path, init), options);
  }
  /** Read sanitized read-only usage overview projection and provider availability metadata. */
  readUsageOverview(options: { signal?: AbortSignal } = {}) {
    return readUsageOverviewRequest((path, init) => this.request(path, init), options);
  }
  /** Read sanitized read-only summary cards across registered extension summary providers. */
  readExtensionSummaries(options: { signal?: AbortSignal } = {}) {
    return readExtensionSummariesRequest((path, init) => this.request(path, init), options);
  }
  /** Lightweight unauthenticated liveness and server version probe (`GET /healthz`). */
  health(options: { signal?: AbortSignal } = {}) {
    return this.request<PierHealth>('/healthz', options, true);
  }
  /** Lightweight authenticated daemon status probe (`GET /api/daemon/status`, zero catalog fan-out). */
  daemonStatus(options: { signal?: AbortSignal } = {}) {
    return this.request<DaemonStatus>('/api/daemon/status', options);
  }
  /** Inspect the local detached runtime broker status and any upgrade blockers. */
  runtimeBrokerStatus(options: { signal?: AbortSignal } = {}) {
    return this.request<RuntimeBrokerStatusSummary>('/api/runtime-broker/status', options);
  }
  /** Gracefully or forcefully reload the local detached runtime broker. */
  reloadRuntimeBroker(options: { force?: boolean; signal?: AbortSignal } = {}) {
    return this.request<RuntimeBrokerReloadResult>('/api/runtime-broker/reload', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options.force ? { force: true } : {}),
    });
  }
  pluginAgentTools(access: PierMcpAccess) {
    return this.request<PluginAgentToolDescriptor[]>(
      '/api/agent/tools?access=' + encodeURIComponent(access),
      {},
    );
  }
  listPluginAgentTools(access: PierMcpAccess) {
    return this.pluginAgentTools(access);
  }
  callPluginAgentTool(
    name: string,
    args: Record<string, unknown>,
    access: PierMcpAccess,
    caller?: { sessionId?: string; requestId?: string },
  ) {
    return this.request<object>(
      '/api/agent/tools/' + encodeURIComponent(name) + '?access=' + encodeURIComponent(access),
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(caller?.sessionId && { 'x-pier-mcp-session-id': caller.sessionId }),
          ...(caller?.requestId && { 'x-pier-mcp-request-id': caller.requestId }),
        },
        body: JSON.stringify(args),
      },
    );
  }
  generatedAccessPassword() {
    return this.request<{ password: string | null }>('/api/access/password/generated', {});
  }
  attention(options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {}) {
    const params = new URLSearchParams();
    if (options.sessionIds !== undefined) {
      params.set('sessionIds', options.sessionIds.join(','));
    }
    return this.request<AttentionSnapshot>('/api/attention' + (params.size ? '?' + params : ''), {
      signal: options.signal,
    });
  }
  private parseDismissalsSnapshot(res: {
    dismissals: Record<string, string>;
    revision?: number;
  }): AttentionDismissalsSnapshot {
    const rev = res.revision;
    return {
      dismissals: res.dismissals,
      revision: typeof rev === 'number' && Number.isSafeInteger(rev) ? rev : 0,
    };
  }
  async attentionDismissalsSnapshot(
    options: { signal?: AbortSignal } = {},
  ): Promise<AttentionDismissalsSnapshot> {
    return this.parseDismissalsSnapshot(
      await this.request<{ dismissals: Record<string, string>; revision?: number }>(
        '/api/attention/dismissals',
        options,
      ),
    );
  }
  async attentionDismissals(options: { signal?: AbortSignal } = {}) {
    return (await this.attentionDismissalsSnapshot(options)).dismissals;
  }
  async dismissAttentionSnapshot(
    items: readonly { sessionId: string; updatedAt: string }[],
    options: { signal?: AbortSignal } = {},
  ): Promise<AttentionDismissalsSnapshot> {
    return this.parseDismissalsSnapshot(
      await this.request<{ dismissals: Record<string, string>; revision?: number }>(
        '/api/attention/dismiss',
        {
          ...options,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ items }),
        },
      ),
    );
  }
  async dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    options: { signal?: AbortSignal } = {},
  ) {
    return (await this.dismissAttentionSnapshot(items, options)).dismissals;
  }
  async restoreAttentionSnapshot(
    sessionIds?: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<AttentionDismissalsSnapshot> {
    return this.parseDismissalsSnapshot(
      await this.request<{ dismissals: Record<string, string>; revision?: number }>(
        '/api/attention/restore',
        {
          ...options,
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(sessionIds?.length ? { sessionIds } : {}),
        },
      ),
    );
  }
  async restoreAttention(sessionIds?: readonly string[], options: { signal?: AbortSignal } = {}) {
    return (await this.restoreAttentionSnapshot(sessionIds, options)).dismissals;
  }
  /** Execute a conversation MCP tool in the current workspace, via the center when paired. */
  callAgentTool(tool: AgentTool, args: Record<string, unknown>, localSessionId?: string) {
    return this.workspaceTool<object>(tool, args, undefined, localSessionId);
  }

  private workspaceTool<Result>(
    tool: AgentTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
    localSessionId?: string,
  ) {
    return this.request<Result>('/api/agent-tools', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(localSessionId && { 'x-pier-local-session': localSessionId }),
      },
      body: JSON.stringify({ tool, args }),
      signal,
    });
  }
  subscribe(onEvent: (event: PierEvent) => void, options: PierSubscriptionOptions = {}) {
    const onTokenExpired =
      options.onTokenExpired ?? (this.onTokenExpired ? () => this.refreshAccessToken() : undefined);
    return openPierEventStream({
      base: this.base,
      token: this.token,
      getToken: () => this.token,
      transport: this.transport,
      onEvent,
      options: onTokenExpired ? { ...options, onTokenExpired } : options,
    });
  }
  async list({
    signal,
    includeHidden,
  }: { signal?: AbortSignal; includeHidden?: boolean } = {}): Promise<SessionList> {
    const withHidden = includeHidden === true;
    const path = withHidden ? '/api/sessions?includeHidden=true' : '/api/sessions';
    const previous = withHidden ? this.catalogWithHidden : this.catalog;
    const request = ++this.catalogRequest;
    const response = await this.response(
      path,
      { signal, headers: previous && { 'If-None-Match': previous.etag } },
      !!previous,
    );
    const etag = response.headers.get('etag');
    const normalizeEtag = (value: string | null | undefined) => value?.replace(/^W\//, '');
    if (response.status === 304) {
      if (!previous || normalizeEtag(etag) !== normalizeEtag(previous.etag))
        throw new PierClientError('invalid_revision', '会话目录版本与缓存不一致。', 502);
      if (withHidden) {
        this.catalogWithHiddenReceived = Math.max(this.catalogWithHiddenReceived, request);
      } else {
        this.catalogReceived = Math.max(this.catalogReceived, request);
      }
      return structuredClone(previous.data);
    }
    const data = (await response.json()) as SessionList;
    signal?.throwIfAborted();
    // A slower response must not overwrite a snapshot from a later read.
    if (withHidden) {
      if (request > this.catalogWithHiddenReceived) {
        this.catalogWithHiddenReceived = request;
        this.catalogWithHidden = etag ? { etag, data: structuredClone(data) } : undefined;
      }
    } else if (request > this.catalogReceived) {
      this.catalogReceived = request;
      this.catalog = etag ? { etag, data: structuredClone(data) } : undefined;
    }
    return data;
  }
  /**
   * Fetch incremental catalog changes since `sinceRevision`, with optional `compact-v1`
   * first-screen projection. Falls back transparently to a full snapshot response when
   * the server reports `fullSyncRequired: true`.
   */
  listDelta(
    sinceRevision: number,
    options: {
      includeHidden?: boolean;
      projection?: CatalogProjection;
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ): Promise<CatalogDeltaResponse | CatalogFullSyncResponse> {
    const params = new URLSearchParams({
      sinceRevision: String(Math.max(0, Math.trunc(sinceRevision))),
    });
    if (options.includeHidden) params.set('includeHidden', 'true');
    if (options.projection) params.set('projection', options.projection);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    return this.request<CatalogDeltaResponse | CatalogFullSyncResponse>(
      '/api/sessions?' + params.toString(),
      { signal: options.signal },
    );
  }
  refreshCatalog(options: { includeHidden?: boolean; signal?: AbortSignal } = {}) {
    const path = options.includeHidden
      ? '/api/sessions/refresh?includeHidden=true'
      : '/api/sessions/refresh';
    return this.request<SessionList>(path, { signal: options.signal, method: 'POST' });
  }
  /**
   * Resolve the current principal's role. Clients use this to gate Hub-local
   * admin-only probes (device-less `/api/runtimes`, `/api/directories`,
   * `/api/providers`) so non-admin principals never trigger 403 noise.
   */
  access(options: { signal?: AbortSignal } = {}) {
    return this.request<WorkspaceAccessInfo>('/api/access', { signal: options.signal });
  }
  runtimes(options: { deviceId?: string; signal?: AbortSignal } = {}) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<RuntimeSource[]>('/api/runtimes' + query, { signal: options.signal });
  }
  createCatalog(options: { deviceId?: string; signal?: AbortSignal } = {}) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<CreateCatalogSnapshot>('/api/create/catalog' + query, {
      signal: options.signal,
    });
  }
  directories(options: { path?: string; signal?: AbortSignal } = {}) {
    const query = options.path ? '?path=' + encodeURIComponent(options.path) : '';
    return this.request<DirectoryListing>('/api/directories' + query, {
      signal: options.signal,
    });
  }
  providers(
    options: {
      agent?: Agent;
      wireApi?: ProviderWireApi;
      deviceId?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    const query = new URLSearchParams();
    if (options.agent) query.set('agent', options.agent);
    if (options.wireApi) query.set('wireApi', options.wireApi);
    if (options.deviceId) query.set('deviceId', options.deviceId);
    return this.request<ProviderProfile[]>('/api/providers' + (query.size ? '?' + query : ''), {
      signal: options.signal,
    });
  }
  providerRecommendations(options: { deviceId?: string; signal?: AbortSignal } = {}) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<{ extensions: ProviderExtensionRecommendationGroup[] }>(
      '/api/providers/recommendations' + query,
      { signal: options.signal },
    );
  }
  providerDefaults(options: { deviceId?: string; signal?: AbortSignal } = {}) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<{ defaults: ProviderDefaults }>('/api/providers/defaults' + query, {
      signal: options.signal,
    });
  }
  setProviderDefault(
    wireApi: ProviderWireApi,
    providerId: string | null,
    options: { deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<{ defaults: ProviderDefaults }>(
      '/api/providers/defaults/' + encodeURIComponent(wireApi) + query,
      {
        signal: options.signal,
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ providerId }),
      },
    );
  }
  upsertProvider(input: UpsertProviderInput, options: { signal?: AbortSignal } = {}) {
    const { id, ...body } = input;
    return this.request<ProviderProfile>('/api/providers/' + encodeURIComponent(id), {
      ...options,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  }
  deleteProvider(providerId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ ok: true }>('/api/providers/' + encodeURIComponent(providerId), {
      ...options,
      method: 'DELETE',
    });
  }
  probeProvider(providerId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<ProviderProbeResult>(
      '/api/providers/' + encodeURIComponent(providerId) + '/probe',
      { ...options, method: 'POST' },
    );
  }
  probeProviderDraft(input: ProbeProviderDraftInput, options: { signal?: AbortSignal } = {}) {
    return this.request<ProviderProbeResult>('/api/providers/probe', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  providerModels(
    providerId: string,
    options: { refresh?: boolean; deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.refresh) params.set('refresh', '1');
    if (options.deviceId) params.set('deviceId', options.deviceId);
    const query = params.size ? '?' + params.toString() : '';
    return this.request<ReplyModels>(
      '/api/providers/' + encodeURIComponent(providerId) + '/models' + query,
      { signal: options.signal },
    );
  }
  creationCapabilities(agent: Agent, options: { signal?: AbortSignal } = {}) {
    return this.request<{ pierMcp: boolean }>(
      '/api/sources/' + encodeURIComponent(agent) + '/creation-capabilities',
      options,
    );
  }
  permissionModes(agent: Agent, options: { deviceId?: string; signal?: AbortSignal } = {}) {
    const query = options.deviceId ? '?deviceId=' + encodeURIComponent(options.deviceId) : '';
    return this.request<PermissionMode[]>(
      '/api/sources/' + encodeURIComponent(agent) + '/permission-modes' + query,
      { signal: options.signal },
    );
  }
  createModels(
    agent: Agent,
    cwd?: string,
    options: { provider?: string; deviceId?: string; refresh?: boolean; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (cwd !== undefined) params.set('cwd', cwd);
    if (options.provider) params.set('provider', options.provider);
    if (options.refresh) params.set('refresh', '1');
    if (options.deviceId) params.set('deviceId', options.deviceId);
    const query = params.toString();
    return this.request<ReplyModels>(
      '/api/sources/' + encodeURIComponent(agent) + '/create-models' + (query ? '?' + query : ''),
      { signal: options.signal },
    );
  }
  find(
    query = '',
    options: {
      agent?: Agent;
      deviceId?: string;
      collaboration?: CollaborationFilter;
      scope?: SessionSearchScope;
      limit?: number;
      signal?: AbortSignal;
    } = {},
  ) {
    const params = new URLSearchParams({ query });
    if (options.agent !== undefined) params.set('agent', options.agent);
    if (options.deviceId !== undefined) params.set('deviceId', options.deviceId);
    if (options.collaboration !== undefined) params.set('collaboration', options.collaboration);
    if (options.scope !== undefined) params.set('scope', options.scope);
    if (options.limit !== undefined) params.set('limit', String(options.limit));
    return this.request<SessionMatches>('/api/sessions/search?' + params, {
      signal: options.signal,
    });
  }
  workspaceDevices({ ifRevision, signal }: { ifRevision?: string; signal?: AbortSignal } = {}) {
    return this.workspaceTool<WorkspaceDiscovery<WorkspaceDeviceInventory>>(
      'workspace_devices',
      { ifRevision },
      signal,
    );
  }

  createWorkspaceSession(input: CreateWorkspaceSessionInput) {
    return this.workspaceTool<Receipt>('workspace_session_create', {
      ...input,
      pierMcp: input.pierMcp ?? 'read-write',
    }).catch((error: unknown) =>
      wrapWriteTransportError(
        error,
        input.requestId,
        '未收到跨设备建会话回执，请按操作标识核对操作状态。',
        undefined,
        this.base,
      ),
    );
  }

  async findWorkspaceSessions(query = '', { signal, ...options }: WorkspaceSearchOptions = {}) {
    const result = await this.workspaceTool<WorkspaceDiscovery<WorkspaceSessionMatches>>(
      'sessions_find',
      { query, ...options },
      signal,
    );
    if (typeof result.changed !== 'boolean' || typeof result.revision !== 'string')
      throw new PierClientError(
        'workspace_discovery_unavailable',
        '汇总中心版本暂不提供带版本的工作区目录。',
        409,
      );
    return result;
  }

  readWorkspaceConversation(
    id: string,
    {
      turns,
      ifRevision,
      signal,
    }: { turns?: number; ifRevision?: string; signal?: AbortSignal } = {},
  ) {
    return this.workspaceTool<ConversationRead>(
      'session_read',
      { sessionId: id, turns, ifRevision },
      signal,
    );
  }

  uploadSessionAttachment(
    id: string,
    file: AttachmentUploadSource,
    options?: UploadAttachmentOptions,
  ) {
    return uploadSessionAttachmentRequest(
      (path, init) => this.request(path, init),
      id,
      file,
      options,
    );
  }

  uploadAttachment(file: AttachmentUploadSource, options?: UploadGlobalAttachmentOptions) {
    return uploadAttachmentRequest((path, init) => this.request(path, init), file, options);
  }
}
