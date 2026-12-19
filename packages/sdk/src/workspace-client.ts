import type { PierPluginSummary, PluginAgentToolDescriptor } from '@ai-pier/core/plugin';
import { EventSource } from 'eventsource';
import type {
  CollaborationFilter,
  Conversation,
  SessionMatches,
  WorkspaceDeviceInventory,
  WorkspaceDiscovery,
  WorkspaceSessionMatches,
} from '@ai-pier/core/agent-view';
import type { Agent, PierEvent } from '@ai-pier/core';
import type {
  AttentionSnapshot,
  DeviceEnrollInput,
  DeviceEnrollResult,
  DevicePairCodeResult,
  DevicePairRedeemInput,
  PierMcpAccess,
  DirectoryListing,
  ProbeProviderDraftInput,
  ProviderDefaults,
  ProviderProbeResult,
  ProviderProfile,
  ProviderWireApi,
  Receipt,
  ReplyModels,
  ReplySettings,
  RuntimeSource,
  PermissionMode,
  SessionList,
  SessionMention,
  UpsertProviderInput,
} from '@ai-pier/core';
import { PierTransport, PierClientError } from './transport.ts';
export type ConversationRead =
  | { changed: true; revision: string; conversation: Conversation }
  | { changed: false; revision: string };

export interface PierDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  online: boolean;
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
}
export interface PierWorkspace {
  maintenance?: import('@ai-pier/core').DeviceMaintenance;
  id: string;
  name: string;
  role: 'hub' | 'node';
  /** Auto-detected private HTTPS origin (e.g. from local `tailscale serve`) when running as a hub. */
  suggestedOrigin?: string;
  hub?: {
    id: string;
    origin: string;
    connection: 'disconnected' | 'connecting' | 'connected' | 'revoked';
  };
  devices: PierDevice[];
}
export interface WorkspaceAccessInfo {
  /** Authenticated principal id (absent for scoped share credentials). */
  id?: string;
  role: 'admin' | 'user';
  isAdmin: boolean;
}

export interface DeviceInvitation {
  link: string;
  expiresIn: number;
}
export interface DeviceRegistration {
  hubId: string;
  origin: string;
}

export interface WorkspacePermissionDefault {
  defaultDispatchPermissionMode: 'full-access' | 'auto' | 'ask' | 'read-only' | null;
}

export interface WorkspaceSearchOptions {
  agent?: Agent;
  deviceId?: string;
  collaboration?: CollaborationFilter;
  limit?: number;
  cursor?: string;
  ifRevision?: string;
  signal?: AbortSignal;
}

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
  | 'operation_get';

export interface PierSubscriptionOptions {
  after?: number;
  session?: string;
  onReady?: (cursor: number, reset: boolean) => void;
  onMaintenance?: (notice?: import('@ai-pier/core').DeviceMaintenance) => void;
  onCatalog?: (revision: number) => void;
  onPluginEvent?: (event: PierEvent) => void;
  onError?: (message: string, closed: boolean, status?: number) => void;
  /** A daemon liveness frame, independent of conversation events and replay cursors. */
  onHeartbeat?: () => void;
}

export class WorkspaceClient extends PierTransport {
  private catalog?: { etag: string; data: SessionList };
  private catalogWithHidden?: { etag: string; data: SessionList };
  private catalogRequest = 0;
  private catalogReceived = 0;
  private catalogWithHiddenReceived = 0;
  plugins(options: { signal?: AbortSignal } = {}) {
    return this.request<PierPluginSummary[]>('/api/plugins', options);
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
  callPluginAgentTool(name: string, args: Record<string, unknown>, access: PierMcpAccess) {
    return this.request<object>(
      '/api/agent/tools/' + encodeURIComponent(name) + '?access=' + encodeURIComponent(access),
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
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
  async attentionDismissals(options: { signal?: AbortSignal } = {}) {
    const res = await this.request<{ dismissals: Record<string, string> }>(
      '/api/attention/dismissals',
      options,
    );
    return res.dismissals;
  }
  async dismissAttention(
    items: readonly { sessionId: string; updatedAt: string }[],
    options: { signal?: AbortSignal } = {},
  ) {
    const res = await this.request<{ dismissals: Record<string, string> }>(
      '/api/attention/dismiss',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ items }),
      },
    );
    return res.dismissals;
  }
  async restoreAttention(sessionIds?: readonly string[], options: { signal?: AbortSignal } = {}) {
    const res = await this.request<{ dismissals: Record<string, string> }>(
      '/api/attention/restore',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(sessionIds?.length ? { sessionIds } : {}),
      },
    );
    return res.dismissals;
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
    const url = new URL(this.base + '/api/events', globalThis.location?.href);
    if (options.after !== undefined) url.searchParams.set('after', String(options.after));
    if (options.session) url.searchParams.set('session', options.session);
    const stream = new EventSource(url, {
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        if (this.token) headers.set('Authorization', 'Bearer ' + this.token);
        const response = await this.transport(input, { ...init, headers, redirect: 'error' });
        // A temporary gateway outage interrupts this read-only subscription. Use EventSource's
        // own reconnect timer and Last-Event-ID; other HTTP errors retain its terminal semantics.
        if (response.status === 502 || response.status === 503 || response.status === 504) {
          await response.body?.cancel();
          throw new Error(`事件服务暂时不可用（HTTP ${response.status}）`);
        }
        return response;
      },
    });
    stream.addEventListener('pier', (e) => onEvent(JSON.parse(e.data) as PierEvent));
    stream.addEventListener('plugin', (e) =>
      options.onPluginEvent?.(JSON.parse(e.data) as PierEvent),
    );
    stream.addEventListener('maintenance', (e) => {
      const { notice } = JSON.parse(e.data) as {
        notice: import('@ai-pier/core').DeviceMaintenance | null;
      };
      options.onMaintenance?.(notice ?? undefined);
    });
    stream.addEventListener('catalog', (e) => {
      const { revision } = JSON.parse(e.data) as { revision: number };
      if (Number.isSafeInteger(revision)) options.onCatalog?.(revision);
    });
    stream.addEventListener('heartbeat', () => options.onHeartbeat?.());
    for (const type of ['ready', 'reset']) {
      stream.addEventListener(type, (e) =>
        options.onReady?.(Number(e.lastEventId), type === 'reset'),
      );
    }
    stream.onerror = (e) =>
      options.onError?.(
        e.message ?? '事件连接中断',
        stream.readyState === EventSource.CLOSED,
        e.code,
      );
    return () => stream.close();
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
    if (response.status === 304) {
      if (!previous || etag !== previous.etag)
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
  refreshCatalog(options: { includeHidden?: boolean; signal?: AbortSignal } = {}) {
    const path = options.includeHidden
      ? '/api/sessions/refresh?includeHidden=true'
      : '/api/sessions/refresh';
    return this.request<SessionList>(path, { signal: options.signal, method: 'POST' });
  }
  devices(options: { signal?: AbortSignal } = {}) {
    return this.request<PierWorkspace>('/api/devices', options);
  }
  getWorkspacePermissionDefault(options: { signal?: AbortSignal } = {}) {
    return this.request<WorkspacePermissionDefault>('/api/workspace/permission-default', options);
  }
  setWorkspacePermissionDefault(
    defaultDispatchPermissionMode:
      | WorkspacePermissionDefault['defaultDispatchPermissionMode']
      | 'unset',
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<WorkspacePermissionDefault>('/api/workspace/permission-default', {
      ...options,
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultDispatchPermissionMode }),
    });
  }
  deviceInvitation(origin: string) {
    return this.request<DeviceInvitation>('/api/devices/invitation', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ origin }),
    });
  }
  createDevicePairCode(options: { origin?: string; signal?: AbortSignal } = {}) {
    return this.request<DevicePairCodeResult>('/api/devices/pair-code', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(options.origin ? { origin: options.origin } : {}),
    });
  }
  joinDevice(invitation: string) {
    return this.registerDevice(invitation);
  }
  /** Register this client's node using a hub invitation. The node owns identity and reconnection. */
  registerDevice(invitation: string, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceRegistration>('/api/devices/join', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ invitation }),
    });
  }
  /** Pair this client's node using a short one-time pair code from the Hub Web/API. */
  pairDeviceWithCode(input: DevicePairRedeemInput, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceRegistration>('/api/devices/pair-with-code', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin: input.origin,
        code: input.code,
        ...(input.pin !== undefined && { pin: input.pin }),
        ...(input.name !== undefined && { name: input.name }),
      }),
    });
  }
  /** Enroll this client's node directly into a managed Hub using a host auth token. */
  enrollDevice(input: DeviceEnrollInput, options: { signal?: AbortSignal } = {}) {
    return this.request<DeviceEnrollResult>('/api/devices/enroll', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        origin: input.origin,
        authToken: input.authToken,
        ...(input.pin !== undefined && { pin: input.pin }),
        ...(input.name !== undefined && { name: input.name }),
      }),
    });
  }
  leaveDevice(options: { force?: boolean; signal?: AbortSignal } = {}) {
    return this.request<{ ok: boolean }>('/api/devices/leave', {
      signal: options.signal,
      method: 'POST',
      ...(options.force
        ? {
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ force: true }),
          }
        : {}),
    });
  }
  pruneOfflineDevices(maxAgeDays = 7, options: { signal?: AbortSignal } = {}) {
    return this.request<{ removed: string[] }>(
      '/api/devices/offline?maxAgeDays=' + encodeURIComponent(String(maxAgeDays)),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  renameDevice(id: string, name: string) {
    return this.request<{ id: string; name: string }>('/api/devices/' + encodeURIComponent(id), {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
  }
  revokeDevice(id: string) {
    return this.request<{ ok: true }>('/api/devices/' + encodeURIComponent(id), {
      method: 'DELETE',
    });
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
    options: { provider?: string; deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (cwd !== undefined) params.set('cwd', cwd);
    if (options.provider) params.set('provider', options.provider);
    if (options.deviceId) params.set('deviceId', options.deviceId);
    const query = params.toString();
    return this.request<ReplyModels>(
      '/api/sources/' + encodeURIComponent(agent) + '/create-models' + (query ? '?' + query : ''),
      { signal: options.signal },
    );
  }
  find(query = '', options: { agent?: Agent; limit?: number; signal?: AbortSignal } = {}) {
    const params = new URLSearchParams({ query });
    if (options.agent !== undefined) params.set('agent', options.agent);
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

  createWorkspaceSession(input: {
    deviceId: string;
    agent: Agent;
    cwd: string;
    text: string;
    requestId: string;
    pierMcp?: PierMcpAccess;
    settings?: ReplySettings;
    mentions?: readonly SessionMention[];
    pluginData?: Record<string, unknown>;
    callerSessionId?: string;
    supervisorSessionId?: string;
    sourceSessionId?: string;
    lineageKind?: 'fork' | 'switch-runtime';
  }) {
    return this.workspaceTool<Receipt>('workspace_session_create', {
      ...input,
      pierMcp: input.pierMcp ?? 'read-write',
    });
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
}
