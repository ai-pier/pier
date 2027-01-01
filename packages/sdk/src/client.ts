import { readQuotaAttribution } from './quota-attribution.ts';
import { readSessionHistoryRequest, readSessionPromptsRequest } from './session-prompts.ts';
import {
  readPluginStateRequest,
  readQuotaOverviewRequest,
  readSessionDailyActivityRequest,
  readSessionTopologyRequest,
  writePluginStateRequest,
} from './hud-client.ts';
import { resolveSessionRequest } from './session-resolve.ts';
import {
  cancelSessionQueuedMessage,
  readSessionQueue,
  sendSessionQueuedMessageNow,
} from './session-queue.ts';
import {
  addSessionGroupMemberRequest,
  createSessionGroupRequest,
  detachSessionGroupMemberRequest,
  getSessionGroupRequest,
  listSessionGroupsRequest,
  switchSessionGroupRequest,
  type AddSessionGroupMemberInput,
  type CreateSessionGroupInput,
  type SwitchSessionGroupInput,
} from './session-groups.ts';
import {
  createSessionShareRequest,
  issueSessionGrantRequest,
  listSessionGrantsRequest,
  listSessionSharesRequest,
  revokeSessionGrantRequest,
  revokeSessionShareRequest,
  updateSessionSharePasswordRequest,
} from './session-shares.ts';
import type { Conversation } from '@ai-pier/core/agent-view';
import type {
  Agent,
  Approval,
  CreateSessionShareInput,
  Decision,
  Detail,
  DetailReadOptions,
  ExecutionPresetsResponse,
  HistoryPage,
  SessionHistoryRequest,
  IssueSessionGrantInput,
  IssuedSessionGrant,
  LiveConversation,
  Operation,
  PatchExecutionPreset,
  PeerMessageReplyMode,
  PermissionMode,
  PierMcpAccess,
  PluginStateWriteOptions,
  QuestionResponse,
  Receipt,
  RecordExecutionPreset,
  ReplyImage,
  ReplyModels,
  ReplySettings,
  ResolveSessionInput,
  SendQueuedMessageNowIntent,
  SessionArchiveResult,
  SessionArtifact,
  SessionDailyActivityOptions,
  SessionGrantSummary,
  SessionMention,
  SessionRenameResult,
  SessionShare,
  SessionShareStatus,
  SessionStatusSummary,
  SessionVisibility,
  SessionWaitResult,
  SessionWaitUntil,
  ShareLoginResult,
  ToolBody,
  ToolBodyRef,
  TurnDelivery,
} from '@ai-pier/core';
import { WorkspaceClient, type ConversationRead } from './workspace-client.ts';
import { PierClientError, wrapWriteTransportError } from './transport.ts';
import type { CreateSessionOptions, ForkSessionOptions } from './session-options.ts';
export type { CreateSessionOptions, ForkSessionOptions };

export class PierClient extends WorkspaceClient {
  /** Lightweight source attribution, with no transcript or quota account data required. */
  quotaAttribution(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return readQuotaAttribution(this, sessionId, options);
  }
  /** Read normalized quota overview items across local and paired devices. */
  private readonly boundRequest = <T>(path: string, init: RequestInit) =>
    this.request<T>(path, init);
  readQuotaOverview(options: { deviceId?: string; signal?: AbortSignal } = {}) {
    return readQuotaOverviewRequest(this.boundRequest, options);
  }
  /** Read sanitized session topology entries and provider availability metadata. */
  readSessionTopology(options: { sessionIds?: readonly string[]; signal?: AbortSignal } = {}) {
    return readSessionTopologyRequest(this.boundRequest, options);
  }
  /** Read daily completed-turn statistics across visible sessions. */
  readSessionDailyActivity(options: SessionDailyActivityOptions = {}) {
    return readSessionDailyActivityRequest(this.boundRequest, options);
  }
  /** Read per-principal plugin KV state (`{ state: null, updatedAt: null }` when unset). */
  readPluginState<T extends Record<string, unknown> = Record<string, unknown>>(
    pluginId: string,
    options: { signal?: AbortSignal } = {},
  ) {
    return readPluginStateRequest<T>(this.boundRequest, pluginId, options);
  }
  /** Persist per-principal plugin KV state (plain JSON object, <= 64 KiB UTF-8, optional OCC `expectedRevision`). */
  writePluginState<T extends Record<string, unknown> = Record<string, unknown>>(
    pluginId: string,
    state: T,
    options: PluginStateWriteOptions = {},
  ) {
    return writePluginStateRequest<T>(this.boundRequest, pluginId, state, options);
  }
  /** Read the active durable and native message queue for a session. */
  sessionQueue(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return readSessionQueue(this.boundRequest, sessionId, options);
  }
  /** Cancel a still-queued daemon message before it begins dispatching. */
  cancelQueuedMessage(sessionId: string, queuedId: string, options: { signal?: AbortSignal } = {}) {
    return cancelSessionQueuedMessage(this.boundRequest, sessionId, queuedId, options);
  }
  /** Immediately send a queued daemon message (direct dispatch, live steer, or interrupt-and-prioritize). */
  sendQueuedMessageNow(
    sessionId: string,
    queuedId: string,
    options: { signal?: AbortSignal; intent?: SendQueuedMessageNowIntent } = {},
  ) {
    return sendSessionQueuedMessageNow(this.boundRequest, sessionId, queuedId, options);
  }
  /** Resolve a native session directly by nativeId or adapter hint without scanning the full catalog. */
  resolveSession(input: ResolveSessionInput, options: { signal?: AbortSignal } = {}) {
    return resolveSessionRequest(this.boundRequest, input, options);
  }
  /** List logical session groups visible to the current principal. */
  listSessionGroups(options: { signal?: AbortSignal } = {}) {
    return listSessionGroupsRequest(this.boundRequest, options);
  }
  /** Read a single logical session group by ID. */
  getSessionGroup(groupId: string, options: { signal?: AbortSignal } = {}) {
    return getSessionGroupRequest(this.boundRequest, groupId, options);
  }
  /** Create a logical session group by linking an existing session or spawning a new member. */
  createSessionGroup(input: CreateSessionGroupInput, options: { signal?: AbortSignal } = {}) {
    return createSessionGroupRequest(this.boundRequest, input, options);
  }
  /** Add an existing or newly spawned session member into a logical session group. */
  addSessionGroupMember(
    groupId: string,
    input: AddSessionGroupMemberInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return addSessionGroupMemberRequest(this.boundRequest, groupId, input, options);
  }
  /** Atomically hand off and switch the unique active session in a logical session group. */
  switchSessionGroup(
    groupId: string,
    input: SwitchSessionGroupInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return switchSessionGroupRequest(this.boundRequest, groupId, input, options);
  }
  /** Detach a member from a logical session group into a standalone session. */
  detachSessionGroupMember(
    groupId: string,
    sessionId: string,
    options: {
      promoteSessionId?: string;
      strictPromote?: boolean;
      reason?: string;
      signal?: AbortSignal;
    } = {},
  ) {
    return detachSessionGroupMemberRequest(this.boundRequest, groupId, sessionId, options);
  }

  /** Reuse this transport and authorization only within the configured origin. */
  withBaseUrl(baseUrl: string): PierClient {
    const origin = globalThis.location?.href ?? 'http://localhost/';
    const target = new URL(baseUrl || '/', origin);
    if (
      target.origin !== new URL(this.base || '/', origin).origin ||
      target.search ||
      target.hash ||
      target.username ||
      target.password
    ) {
      throw new Error('Expected a base URL on the client origin');
    }
    return new PierClient({
      baseUrl,
      token: this.token,
      fetch: this.transport,
      ...(this.onTokenExpired && { onTokenExpired: this.onTokenExpired }),
    });
  }

  listSessionShares(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return listSessionSharesRequest((p, i) => this.request(p, i), sessionId, options);
  }
  createSessionShare(
    sessionId: string,
    input: CreateSessionShareInput,
    options: { signal?: AbortSignal } = {},
  ) {
    return createSessionShareRequest((p, i) => this.request(p, i), sessionId, input, options);
  }
  updateSessionSharePassword(
    sessionId: string,
    shareId: string,
    password: string,
    options: { signal?: AbortSignal } = {},
  ) {
    return updateSessionSharePasswordRequest(
      (p, i) => this.request(p, i),
      sessionId,
      shareId,
      password,
      options,
    );
  }
  revokeSessionShare(sessionId: string, shareId: string, options: { signal?: AbortSignal } = {}) {
    return revokeSessionShareRequest((p, i) => this.request(p, i), sessionId, shareId, options);
  }
  issueSessionGrant(
    sessionId: string,
    input: IssueSessionGrantInput = {},
    options: { signal?: AbortSignal } = {},
  ) {
    return issueSessionGrantRequest((p, i) => this.request(p, i), sessionId, input, options);
  }
  listSessionGrants(sessionId: string, options: { signal?: AbortSignal } = {}) {
    return listSessionGrantsRequest((p, i) => this.request(p, i), sessionId, options);
  }
  revokeSessionGrant(sessionId: string, grantId: string, options: { signal?: AbortSignal } = {}) {
    return revokeSessionGrantRequest((p, i) => this.request(p, i), sessionId, grantId, options);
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
        referrerPolicy: 'same-origin',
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
  readArtifact(sessionId: string, filePath: string, options: { signal?: AbortSignal } = {}) {
    return this.request<SessionArtifact>(
      '/api/sessions/' +
        encodeURIComponent(sessionId) +
        '/artifact?path=' +
        encodeURIComponent(filePath),
      { signal: options.signal },
    );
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
  renameSession(
    sessionId: string,
    title: string | null,
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionRenameResult> {
    return this.patchSession<SessionRenameResult>(sessionId, { title }, options.signal);
  }
  setSessionArchived(
    sessionId: string,
    archived: boolean,
    options: { signal?: AbortSignal } = {},
  ): Promise<SessionArchiveResult> {
    return this.patchSession<SessionArchiveResult>(sessionId, { archived }, options.signal);
  }
  private patchSession<T extends SessionRenameResult | SessionArchiveResult>(
    sessionId: string,
    change: { title: string | null } | { archived: boolean },
    signal?: AbortSignal,
  ): Promise<T> {
    return this.request<T>('/api/sessions/' + encodeURIComponent(sessionId), {
      signal,
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(change),
    });
  }
  sessionPermissionModes(id: string, options: { signal?: AbortSignal } = {}) {
    return this.request<PermissionMode[]>(
      '/api/sessions/' + encodeURIComponent(id) + '/permission-modes',
      options,
    );
  }
  setSessionPermissionMode(id: string, mode: string) {
    return this.request<{ permissionMode: string }>(
      '/api/sessions/' + encodeURIComponent(id) + '/permission-mode',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      },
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
    const {
      title,
      images,
      settings,
      mentions,
      pierMcp,
      pluginData,
      maxPermissionMode,
      visibility,
      ephemeral,
      delegatedOwnerId,
      callerSessionId,
      supervisorSessionId,
      sourceSessionId,
      lineageKind,
    } = creation;
    return this.request<Receipt>('/api/sessions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent,
        cwd,
        text,
        requestId,
        ...(title !== undefined && { title }),
        ...(images?.length && { images }),
        ...(settings && { settings }),
        ...(mentions?.length && { mentions }),
        ...(pierMcp && { pierMcp }),
        ...(maxPermissionMode !== undefined && { maxPermissionMode }),
        ...(visibility !== undefined && { visibility }),
        ...(ephemeral !== undefined && { ephemeral }),
        ...(delegatedOwnerId !== undefined && { delegatedOwnerId }),
        ...(callerSessionId && { callerSessionId }),
        ...(supervisorSessionId && { supervisorSessionId }),
        ...(sourceSessionId && { sourceSessionId }),
        ...(lineageKind && { lineageKind }),
        pluginData,
      }),
    }).catch((err: unknown) =>
      this.wrapWriteError(err, requestId, '未收到建会话回执，请按操作标识核对会话与操作状态。'),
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
        ...(options.explicitModel !== undefined && { explicitModel: options.explicitModel }),
        ...(options.mentions?.length && { mentions: options.mentions }),
        ...(options.pierMcp && { pierMcp: options.pierMcp }),
        ...(options.agent && { agent: options.agent }),
        ...(options.cwd && { cwd: options.cwd }),
        ...(options.maxPermissionMode !== undefined && {
          maxPermissionMode: options.maxPermissionMode,
        }),
        ...(options.visibility !== undefined && { visibility: options.visibility }),
        ...(options.ephemeral !== undefined && { ephemeral: options.ephemeral }),
        ...(options.delegatedOwnerId !== undefined && {
          delegatedOwnerId: options.delegatedOwnerId,
        }),
      }),
    }).catch((err: unknown) =>
      this.wrapWriteError(
        err,
        requestId,
        '未收到 Fork 回执，请核对原会话与会话列表。',
        options.signal,
      ),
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
    const revision = /^(?:W\/)?"([0-9a-f]{64})"$/.exec(res.headers.get('etag') ?? '')?.[1];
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
  readHistory(id: string, options: SessionHistoryRequest & { signal?: AbortSignal }) {
    return readSessionHistoryRequest(this.boundRequest, id, options);
  }
  readPrompts(id: string, options: { signal?: AbortSignal } = {}) {
    return readSessionPromptsRequest(this.boundRequest, id, options);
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
  executionPresets(options: { signal?: AbortSignal } = {}) {
    return this.request<ExecutionPresetsResponse>('/api/workspace/execution-presets', options);
  }
  recordExecutionPreset(input: RecordExecutionPreset) {
    return this.request<ExecutionPresetsResponse>('/api/workspace/execution-presets/record', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    });
  }
  patchExecutionPreset(id: string, input: PatchExecutionPreset) {
    return this.request<ExecutionPresetsResponse>(
      '/api/workspace/execution-presets/' + encodeURIComponent(id),
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    );
  }
  deleteExecutionPreset(id: string) {
    return this.request<ExecutionPresetsResponse>(
      '/api/workspace/execution-presets/' + encodeURIComponent(id),
      { method: 'DELETE' },
    );
  }
  replyModels(id: string, options: { refresh?: boolean; signal?: AbortSignal } = {}) {
    return this.request<ReplyModels>(
      '/api/sessions/' + encodeURIComponent(id) + '/models' + (options.refresh ? '?refresh=1' : ''),
      { signal: options.signal },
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
  answerQuestion(id: string, response: QuestionResponse, requestId: string) {
    return this.request<Receipt>('/api/sessions/' + encodeURIComponent(id) + '/questions/answer', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...response, requestId }),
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
  private wrapWriteError(err: unknown, rid: string, msg: string, signal?: AbortSignal): never {
    return wrapWriteTransportError(err, rid, msg, signal, this.base);
  }
  send(
    id: string,
    text: string,
    requestId: string,
    options: {
      signal?: AbortSignal;
      images?: readonly ReplyImage[];
      delivery?: TurnDelivery;
      queueIfBusy?: boolean;
      sendNowIfBusy?: boolean;
      skipGroupActiveCheck?: boolean;
      settings?: ReplySettings;
      mentions?: readonly SessionMention[];
      actor?: 'agent';
      /** Public sender ID. With a sender, replyMode defaults to caller-waits. */
      fromSessionId?: string;
      replyMode?: PeerMessageReplyMode;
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
        fromSessionId: options.fromSessionId,
        replyMode: options.replyMode,
        ...(options.images?.length && { images: options.images }),
        ...(options.settings && { settings: options.settings }),
        ...(options.mentions?.length && { mentions: options.mentions }),
        ...(options.delivery && { delivery: options.delivery }),
        ...(options.queueIfBusy !== undefined && { queueIfBusy: options.queueIfBusy }),
        ...(options.sendNowIfBusy !== undefined && { sendNowIfBusy: options.sendNowIfBusy }),
        ...(options.skipGroupActiveCheck !== undefined && {
          skipGroupActiveCheck: options.skipGroupActiveCheck,
        }),
      }),
    }).catch((err: unknown) =>
      this.wrapWriteError(err, requestId, '未收到投递回执，等待确认送达状态。', options.signal),
    );
  }
}
