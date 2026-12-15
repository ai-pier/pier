import { EventSource } from 'eventsource';
export {
  computeMatterSessionIndexStatus,
  matterSessionWorkStates,
  matterSessionIndexStatuses,
  delegationStatuses,
  extractMentionDigest,
  formatMatterCallbackEnvelope,
  formatMatterEnvelope,
  formatMentionEnvelope,
  isPierTurnTerminal,
  matterContextModes,
  matterLimits,
  matterMemoryKeyPattern,
  matterSessionRoles,
  matterStatuses,
  nativeProviderId,
  parseMatterCallbackEnvelope,
  parseMatterEnvelope,
  parseMentionEnvelope,
  providerIdPattern,
  providerWireApis,
  replyImageLimits,
  resolveMentionSummaryNeed,
  sessionMentionLimits,
  sessionMentionModes,
  sessionWaitTargets,
  shareIdPattern,
  shareModes,
  shouldAutoSummarizeMention,
} from '@ai-pier/core';
export type {
  AssignMatterSessionInput,
  CreateDelegationInput,
  CreateMatterContext,
  CreateMatterInput,
  DelegationStatus,
  EffectiveMatterMemory,
  InheritedMemoryGroup,
  Matter,
  MatterCallbackEventItem,
  MatterContextMode,
  MatterContextSnapshot,
  MatterContextFilter,
  MatterSessionIndexStatus,
  UpdateMatterSessionIndexInput,
  MatterDelegation,
  MatterEnvelopeInfo,
  MatterEscalation,
  MatterMemberSummary,
  MatterMemoryEntry,
  MatterPolicy,
  MatterSessionBinding,
  MatterSessionRole,
  MatterSessionWorkState,
  MatterRosterSummary,
  MatterStatus,
  MatterWorkspaceSnapshot,
  ParsedMatterEnvelope,
  ParsedSessionMention,
  ReplyImage,
  ResolvedSessionMention,
  SessionMention,
  SessionMentionMode,
  UpdateDelegationInput,
  UpdateMatterInput,
  UpsertMatterMemoryInput,
} from '@ai-pier/core';
import type {
  CollaborationFilter,
  Conversation,
  SessionMatches,
  WorkspaceDeviceInventory,
  WorkspaceDiscovery,
  WorkspaceSessionMatches,
} from '@ai-pier/core/agent-view';
import type { Agent, PierEvent, ReplyImage } from '@ai-pier/core';
import type {
  Approval,
  AssignMatterSessionInput,
  CreateDelegationInput,
  CreateMatterContext,
  CreateMatterInput,
  CreateSessionShareInput,
  Decision,
  Detail,
  DetailReadOptions,
  DeviceEnrollInput,
  DeviceEnrollResult,
  DevicePairCodeResult,
  DevicePairRedeemInput,
  EffectiveMatterMemory,
  PierMcpAccess,
  DirectoryListing,
  HistoryPage,
  HistoryRequest,
  IssueSessionGrantInput,
  IssuedSessionGrant,
  LiveConversation,
  Matter,
  MatterContextSnapshot,
  MatterContextFilter,
  MatterSessionIndexStatus,
  UpdateMatterSessionIndexInput,
  MatterDelegation,
  MatterMemoryEntry,
  MatterSessionBinding,
  MatterWorkspaceSnapshot,
  Operation,
  ProbeProviderDraftInput,
  ProviderProbeResult,
  ProviderProfile,
  ProviderWireApi,
  Receipt,
  ReplyModels,
  ReplySettings,
  RuntimeSource,
  PermissionMode,
  SessionGrantSummary,
  SessionList,
  SessionMention,
  SessionShare,
  SessionShareStatus,
  SessionStatusSummary,
  SessionWaitResult,
  SessionWaitUntil,
  ShareLoginResult,
  ShareMode,
  ToolBody,
  ToolBodyRef,
  UpdateDelegationInput,
  UpdateMatterInput,
  UpsertMatterMemoryInput,
  UpsertProviderInput,
} from '@ai-pier/core';
export { pierMcpServers } from './mcp-config.ts';
export type { PierMcpConfigOptions } from './mcp-config.ts';
export type {
  PierEvent,
  PierObservation,
  EventKind,
  Activity,
  Presentation,
  Detail,
  DetailReadOptions,
  PierMcpAccess,
  StdioMcpServer,
  HistoryPage,
  HistoryRequest,
  LiveConversation,
  LiveMessage,
  LiveVersion,
  Receipt,
  Session,
  SessionList,
  RuntimeSource,
  ToolBody,
  ToolBodyRef,
  SourceIssue,
  Message,
  Operation,
  Approval,
  Decision,
  ReplyControls,
  ReplyModel,
  ReplyModels,
  ReplySettings,
  PermissionMode,
  ProviderWireApi,
  ProviderProfile,
  UpsertProviderInput,
  ProbeProviderDraftInput,
  ProviderProbeResult,
  ForkAdapterOptions,
  ShareMode,
  SessionShare,
  CreateSessionShareInput,
  SessionShareStatus,
  ShareLoginResult,
  SessionGrantSummary,
  IssuedSessionGrant,
  IssueSessionGrantInput,
  SessionWaitUntil,
  SessionWaitResult,
  SessionStatusSummary,
  DeviceEnrollInput,
  DeviceEnrollResult,
  DevicePairCodeResult,
  DevicePairRedeemInput,
} from '@ai-pier/core';

export type {
  CollaborationFilter,
  Conversation,
  SessionMatches,
  WorkspaceDeviceInventory,
  WorkspaceDeviceSummary,
  WorkspaceDiscovery,
  WorkspaceSessionMatches,
} from '@ai-pier/core/agent-view';
export type ConversationRead =
  | { changed: true; revision: string; conversation: Conversation }
  | { changed: false; revision: string };

export interface CreateSessionOptions {
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  mentions?: readonly SessionMention[];
  pierMcp?: PierMcpAccess;
  matterContext?: CreateMatterContext;
}

export interface ForkSessionOptions {
  text?: string;
  images?: readonly ReplyImage[];
  settings?: ReplySettings;
  mentions?: readonly SessionMention[];
  pierMcp?: PierMcpAccess;
  signal?: AbortSignal;
}

export interface PierDevice {
  id: string;
  name: string;
  ownerId?: string;
  platform?: string;
  nodeVersion?: string;
  lastSeen?: string;
  online: boolean;
}
export interface PierWorkspace {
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
export interface DeviceInvitation {
  link: string;
  expiresIn: number;
}
export interface DeviceRegistration {
  hubId: string;
  origin: string;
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
  | 'operation_get'
  | 'matters_list'
  | 'matter_create'
  | 'matter_context'
  | 'matter_session_note'
  | 'matter_memory_upsert'
  | 'matter_memory_delete'
  | 'matter_dispatch'
  | 'matter_delegate'
  | 'matter_escalate';

export interface PierSubscriptionOptions {
  after?: number;
  session?: string;
  onReady?: (cursor: number, reset: boolean) => void;
  onCatalog?: (revision: number) => void;
  onError?: (message: string, closed: boolean, status?: number) => void;
}

export class PierClientError extends Error {
  readonly code: string;
  readonly status: number;
  readonly requestId?: string;
  constructor(code: string, message: string, status: number, requestId?: string) {
    super(message);
    this.name = 'PierClientError';
    this.code = code;
    this.status = status;
    this.requestId = requestId;
  }
}

export class PierClient {
  private readonly base: string;
  private readonly token: string;
  private readonly transport: typeof fetch;
  private catalog?: { etag: string; data: SessionList };
  private catalogRequest = 0;
  private catalogReceived = 0;
  constructor(options: { baseUrl?: string; token?: string; fetch?: typeof fetch } = {}) {
    this.base = (options.baseUrl ?? '').replace(/\/$/, '');
    this.token = options.token ?? '';
    this.transport = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  }

  private async response(
    path: string,
    init: RequestInit,
    acceptNotModified = false,
    omitAuth = false,
  ): Promise<Response> {
    const headers = new Headers(init.headers);
    if (this.token && !omitAuth) headers.set('Authorization', 'Bearer ' + this.token);
    const res = await this.transport(this.base + path, {
      ...init,
      headers,
      redirect: 'error',
      cache: 'no-store',
    });
    if (!res.ok && !(acceptNotModified && res.status === 304)) {
      const data = await res.json().catch(() => ({}));
      throw new PierClientError(
        data.error?.code ?? 'http_error',
        data.error?.message ?? res.statusText,
        res.status,
        data.requestId,
      );
    }
    return res;
  }
  private async request<T>(path: string, init: RequestInit, omitAuth = false): Promise<T> {
    return (await this.response(path, init, false, omitAuth)).json() as Promise<T>;
  }
  generatedAccessPassword() {
    return this.request<{ password: string | null }>('/api/access/password/generated', {});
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
  listSessionShares(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<SessionShare[]>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/shares',
      options,
    );
  }
  createSessionShare(
    sessionId: string,
    input: CreateSessionShareInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<SessionShare>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/shares',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          password: input.password,
          ...(input.mode !== undefined && { mode: input.mode }),
          ...(input.ttlHours !== undefined && { ttlHours: input.ttlHours }),
        }),
      },
    );
  }
  updateSessionSharePassword(
    sessionId: string,
    shareId: string,
    password: string,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<{ ok: true }>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/shares/' + encodeURIComponent(shareId),
      {
        ...options,
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      },
    );
  }
  revokeSessionShare(sessionId: string, shareId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ ok: true }>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/shares/' + encodeURIComponent(shareId),
      { ...options, method: 'DELETE' },
    );
  }
  issueSessionGrant(
    sessionId: string,
    input: IssueSessionGrantInput = {},
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<IssuedSessionGrant>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/grants',
      {
        ...options,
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
  listSessionGrants(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<SessionGrantSummary[]>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/grants',
      options,
    );
  }
  revokeSessionGrant(sessionId: string, grantId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ ok: true }>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/grants/' + encodeURIComponent(grantId),
      { ...options, method: 'DELETE' },
    );
  }
  waitSession(
    sessionId: string,
    options: {
      until?: SessionWaitUntil;
      afterCursor?: number;
      timeoutSeconds?: number;
      signal?: AbortSignal;
    } = {},
  ) {
    return this.request<SessionWaitResult>(
      '/api/sessions/' + encodeURIComponent(sessionId) + '/wait',
      {
        signal: options.signal,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(options.until !== undefined && { until: options.until }),
          ...(options.afterCursor !== undefined && { afterCursor: options.afterCursor }),
          ...(options.timeoutSeconds !== undefined && { timeoutSeconds: options.timeoutSeconds }),
        }),
      },
    );
  }
  shareStatus(shareId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<SessionShareStatus>(
      '/api/shares/' + encodeURIComponent(shareId) + '/status',
      options,
      true,
    );
  }
  loginShare(shareId: string, password: string, options: { signal?: AbortSignal } = {}) {
    return this.request<ShareLoginResult>(
      '/api/shares/' + encodeURIComponent(shareId) + '/login',
      {
        ...options,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password }),
      },
      true,
    );
  }
  async html(id: string, key: string, options: { signal?: AbortSignal } = {}) {
    const result = await this.request<{ html: string }>(
      '/api/sessions/' + encodeURIComponent(id) + '/visualizations/' + encodeURIComponent(key),
      options,
    );
    return result.html;
  }
  /** Execute a conversation MCP tool in the current workspace, via the center when paired. */
  callAgentTool(tool: AgentTool, args: Record<string, unknown>) {
    return this.workspaceTool<object>(tool, args);
  }

  private workspaceTool<Result>(
    tool: AgentTool,
    args: Record<string, unknown>,
    signal?: AbortSignal,
  ) {
    return this.request<Result>('/api/agent-tools', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool, args }),
      signal,
    });
  }
  async image(
    id: string,
    key: string,
    options: { size?: 'thumb' | 'full'; signal?: AbortSignal } = {},
  ) {
    const path =
      '/api/sessions/' +
      encodeURIComponent(id) +
      '/images/' +
      encodeURIComponent(key) +
      '?size=' +
      (options.size === 'full' ? 'full' : 'thumb');
    return (await this.response(path, { signal: options.signal })).blob();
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
    stream.addEventListener('catalog', (e) => {
      const { revision } = JSON.parse(e.data) as { revision: number };
      if (Number.isSafeInteger(revision)) options.onCatalog?.(revision);
    });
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
  async list({ signal }: { signal?: AbortSignal } = {}): Promise<SessionList> {
    const previous = this.catalog;
    const request = ++this.catalogRequest;
    const response = await this.response(
      '/api/sessions',
      { signal, headers: previous && { 'If-None-Match': previous.etag } },
      !!previous,
    );
    const etag = response.headers.get('etag');
    if (response.status === 304) {
      if (!previous || etag !== previous.etag)
        throw new PierClientError('invalid_revision', '会话目录版本与缓存不一致。', 502);
      this.catalogReceived = Math.max(this.catalogReceived, request);
      return structuredClone(previous.data);
    }
    const data = (await response.json()) as SessionList;
    signal?.throwIfAborted();
    // A slower response must not overwrite a snapshot from a later read.
    if (request > this.catalogReceived) {
      this.catalogReceived = request;
      this.catalog = etag ? { etag, data: structuredClone(data) } : undefined;
    }
    return data;
  }
  refreshCatalog(options: { signal?: AbortSignal } = {}) {
    return this.request<SessionList>('/api/sessions/refresh', { ...options, method: 'POST' });
  }
  devices(options: { signal?: AbortSignal } = {}) {
    return this.request<PierWorkspace>('/api/devices', options);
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
  /** Batch-fetch live online/activity status for a set of bound session IDs (max 100). */
  async sessionStatuses(
    sessionIds: readonly string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionStatusSummary[]> {
    const res = await this.request<{ statuses: SessionStatusSummary[] }>('/api/sessions/status', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionIds: [...sessionIds] }),
    });
    return res.statuses;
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
  sessionPermissionModes(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<PermissionMode[]>(
      '/api/sessions/' + encodeURIComponent(id) + '/permission-modes',
      options,
    );
  }
  create(
    agent: Agent,
    cwd: string,
    text: string,
    requestId: string,
    options: CreateSessionOptions,
  ): Promise<Receipt>;
  create(
    agent: Agent,
    cwd: string,
    text: string,
    requestId: string,
    images?: readonly ReplyImage[],
    settings?: ReplySettings,
  ): Promise<Receipt>;
  create(
    agent: Agent,
    cwd: string,
    text: string,
    requestId: string,
    options?: CreateSessionOptions | readonly ReplyImage[],
    legacySettings?: ReplySettings,
  ) {
    const creation: CreateSessionOptions =
      options && !Array.isArray(options)
        ? (options as CreateSessionOptions)
        : { images: options as readonly ReplyImage[] | undefined, settings: legacySettings };
    const { images, settings, mentions, pierMcp, matterContext } = creation;
    return this.request<Receipt>('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent,
        cwd,
        text,
        requestId,
        ...(images?.length && { images }),
        ...(settings && { settings }),
        ...(mentions?.length && { mentions }),
        ...(pierMcp && { pierMcp }),
        ...(matterContext && { matterContext }),
      }),
    });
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
  fork(id: string, requestId: string, options: ForkSessionOptions = {}) {
    return this.request<Receipt>('/api/sessions/' + encodeURIComponent(id) + '/fork', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        requestId,
        ...(options.text !== undefined && { text: options.text }),
        ...(options.images?.length && { images: options.images }),
        ...(options.settings && { settings: options.settings }),
        ...(options.mentions?.length && { mentions: options.mentions }),
        ...(options.pierMcp && { pierMcp: options.pierMcp }),
      }),
    }).catch((error: unknown) => {
      if (error instanceof PierClientError || options.signal?.aborted) throw error;
      throw new PierClientError(
        'delivery_unknown',
        '未收到 Fork 回执，请核对原会话与会话列表。',
        502,
        requestId,
      );
    });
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
    cwd: string,
    options: { provider?: string; deviceId?: string; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams({ cwd });
    if (options.provider) params.set('provider', options.provider);
    if (options.deviceId) params.set('deviceId', options.deviceId);
    return this.request<ReplyModels>(
      '/api/sources/' + encodeURIComponent(agent) + '/create-models?' + params.toString(),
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
    matterContext?: CreateMatterContext;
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

  async readConversation(
    id: string,
    options: { turns?: number; ifRevision?: string; signal?: AbortSignal } = {},
  ): Promise<ConversationRead> {
    const { turns, ifRevision, signal } = options;
    if (ifRevision !== undefined && !/^[0-9a-f]{64}$/.test(ifRevision))
      throw new TypeError('ifRevision 必须是上一次读取返回的 revision');
    const path =
      '/api/sessions/' +
      encodeURIComponent(id) +
      '/conversation' +
      (turns === undefined ? '' : '?turns=' + encodeURIComponent(turns));
    const res = await this.response(
      path,
      {
        signal,
        headers: ifRevision === undefined ? undefined : { 'If-None-Match': '"' + ifRevision + '"' },
      },
      ifRevision !== undefined,
    );
    const revision = /^"([0-9a-f]{64})"$/.exec(res.headers.get('etag') ?? '')?.[1];
    if (!revision || (res.status === 304 && revision !== ifRevision))
      throw new PierClientError(
        'invalid_revision',
        '会话读取回执缺少有效的版本标识',
        502,
        res.headers.get('x-request-id') ?? undefined,
      );
    return res.status === 304
      ? { changed: false, revision }
      : { changed: true, revision, conversation: (await res.json()) as Conversation };
  }
  read(
    id: string,
    { recentTurns, toolBodies, signal }: DetailReadOptions & { signal?: AbortSignal } = {},
  ) {
    const query = new URLSearchParams();
    if (recentTurns !== undefined) query.set('turns', String(recentTurns));
    if (toolBodies) query.set('toolBodies', toolBodies);
    return this.request<Detail>(
      '/api/sessions/' + encodeURIComponent(id) + (query.size ? '?' + query : ''),
      { signal },
    );
  }
  readHistory(
    id: string,
    { before, turns, toolBodies, signal }: HistoryRequest & { signal?: AbortSignal },
  ) {
    const query = new URLSearchParams({ before, turns: String(turns) });
    if (toolBodies) query.set('toolBodies', toolBodies);
    return this.request<HistoryPage>(
      '/api/sessions/' + encodeURIComponent(id) + '/history?' + query,
      { signal },
    );
  }
  readToolBody(
    id: string,
    { turnId, itemId, revision }: ToolBodyRef,
    options: { signal?: AbortSignal } = {},
  ) {
    const query = new URLSearchParams({ turnId, itemId, revision });
    return this.request<ToolBody>(
      '/api/sessions/' + encodeURIComponent(id) + '/tool-body?' + query,
      options,
    );
  }
  readLive(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<LiveConversation>(
      '/api/sessions/' + encodeURIComponent(id) + '/live',
      options,
    );
  }
  replyModels(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<ReplyModels>(
      '/api/sessions/' + encodeURIComponent(id) + '/models',
      options,
    );
  }
  approvals(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<Approval[]>(
      '/api/sessions/' + encodeURIComponent(id) + '/approvals/inspect',
      { ...options, method: 'POST' },
    );
  }
  async decide(id: string, key: string, decision: Decision, requestId = crypto.randomUUID()) {
    await this.request('/api/sessions/' + encodeURIComponent(id) + '/approvals/decision', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key, decision, requestId }),
    });
  }
  interrupt(id: string, turnId: string, requestId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<Receipt>('/api/sessions/' + encodeURIComponent(id) + '/interrupt', {
      ...options,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ turnId, requestId }),
    });
  }
  operation(requestId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<Operation>('/api/operations/' + encodeURIComponent(requestId), options);
  }
  send(
    id: string,
    text: string,
    requestId: string,
    options: {
      signal?: AbortSignal;
      images?: readonly ReplyImage[];
      settings?: ReplySettings;
      mentions?: readonly SessionMention[];
      actor?: 'agent';
    } = {},
  ) {
    return this.request<Receipt>('/api/sessions/' + encodeURIComponent(id) + '/messages', {
      signal: options.signal,
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text,
        requestId,
        ...(options.actor && { actor: options.actor }),
        ...(options.images?.length && { images: options.images }),
        ...(options.settings && { settings: options.settings }),
        ...(options.mentions?.length && { mentions: options.mentions }),
      }),
    }).catch((error: unknown) => {
      if (error instanceof PierClientError || options.signal?.aborted) throw error;
      throw new PierClientError(
        'delivery_unknown',
        '未收到投递回执，等待确认送达状态。',
        502,
        requestId,
      );
    });
  }
  mattersWorkspace(options: { signal?: AbortSignal } = {}) {
    return this.request<MatterWorkspaceSnapshot>('/api/matters/workspace', options);
  }
  async listMatters(
    options: { parentId?: string | null; includeArchived?: boolean; signal?: AbortSignal } = {},
  ) {
    const params = new URLSearchParams();
    if (options.parentId !== undefined) {
      params.set('parentId', options.parentId === null ? 'root' : options.parentId);
    }
    if (options.includeArchived) params.set('includeArchived', '1');
    const res = await this.request<{ matters: Matter[] }>(
      '/api/matters' + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
    return res.matters;
  }
  createMatter(input: CreateMatterInput, options: { signal?: AbortSignal } = {}) {
    return this.request<Matter>('/api/matters', {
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
    return this.request<MatterContextSnapshot>(
      '/api/matters/' + encodeURIComponent(matterId) + (params.size ? '?' + params : ''),
      { signal: options.signal },
    );
  }
  updateMatterSessionIndex(
    sessionId: string,
    input: UpdateMatterSessionIndexInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<{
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
    return this.request<Matter>('/api/matters/' + encodeURIComponent(matterId), {
      signal: options.signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  deleteMatter(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<{ deleted: boolean; matterId: string }>(
      '/api/matters/' + encodeURIComponent(matterId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  sessionMatterContext(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<
      ({ bound: true } & MatterContextSnapshot) | { bound: false; sessionId: string }
    >('/api/matters/sessions/' + encodeURIComponent(sessionId) + '/context', options);
  }
  assignSessionMatter(
    matterId: string,
    input: AssignMatterSessionInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return this.request<MatterSessionBinding>(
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
    return this.request<{ unbound: boolean; sessionId: string }>(
      '/api/matters/sessions/' + encodeURIComponent(sessionId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  getMatterMemory(matterId: string, options: { signal?: AbortSignal } = {}) {
    return this.request<EffectiveMatterMemory>(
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
    return this.request<MatterMemoryEntry>(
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
    return this.request<{ deleted: boolean; matterId: string; key: string }>(
      '/api/matters/' + encodeURIComponent(matterId) + '/memory/' + encodeURIComponent(key),
      { signal: options.signal, method: 'DELETE' },
    );
  }
  createDelegation(input: CreateDelegationInput, options: { signal?: AbortSignal } = {}) {
    return this.request<MatterDelegation>('/api/matters/delegations', {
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
    return this.request<{ receipt: Receipt; delegation?: MatterDelegation }>(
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
    return this.request<MatterDelegation>(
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
    return this.request<MatterDelegation>(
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
    return this.request<{ deleted: boolean; delegationId: string }>(
      '/api/matters/delegations/' + encodeURIComponent(delegationId),
      { signal: options.signal, method: 'DELETE' },
    );
  }
}
