import { readFederatedQuotaAttribution } from './federated-quota.ts';
import type { LocalQuotaService } from '@ai-pier/core';
import {
  agentName,
  PierError,
  nativeProviderId,
  normalizeReplySettings,
  normalizeSourceIssueSeverity,
  type Agent,
  type Decision,
  type Detail,
  type DetailReadOptions,
  type PierMcpAccess,
  type HistoryPage,
  type HistoryRequest,
  type LiveConversation,
  type NativeChange,
  type Operation,
  type PermissionMode,
  type ProviderDefaults,
  type ProviderProfile,
  type ProviderWireApi,
  type Receipt,
  type ReplyImage,
  type ReplyModels,
  type ModelCatalogOptions,
  type ReplySettings,
  type RuntimeSource,
  type Session,
  type SessionArtifact,
  type SessionList,
  type ToolBodyRef,
} from '@ai-pier/core';
import { PierService, type Binding, type PierServiceOptions } from '@ai-pier/core/service';
import type {
  PierDeviceCapabilities,
  PierDevicePluginDescriptor,
  PierDeviceStream,
} from '@ai-pier/core/plugin';
import { z } from 'zod';
import { DeviceHub, parseRemote, remoteSession } from './device-hub.ts';
import {
  fetchRemoteCreateModels,
  fetchRemoteProviderModels,
  fetchRemoteReplyModels,
} from './federated-model-catalog.ts';
import {
  historyMetadata,
  historyPageSchema,
  latestPlanSchema,
  liveSchema,
  localSessionId,
  sessionSchema,
  type sendPolicySchema,
  toolBodySchema,
} from './device-wire.ts';
import { asJournalStorage } from './storage/sqlite.ts';
import type { JournalStorage, JournalStoreInput } from './storage/types.ts';
import type { CollaborativeCreation, RemoteCreationSecurity } from './create-session.ts';

import { sessionArtifactSchema } from './artifact-schema.ts';
export { sessionArtifactSchema };

const detailSchema = z
  .object({
    session: sessionSchema,
    latestPlan: latestPlanSchema.optional(),
    access: z.object({ mode: z.enum(['reply', 'read-only']) }).passthrough(),
    messages: z.array(z.unknown()).max(200000),
    acceptsImages: z.boolean(),
    history: historyMetadata.optional(),
  })
  .passthrough();
/** Local adapters and remote devices share one public API; the remote source remains authoritative. */
export class FederatedService extends PierService {
  readonly hub: DeviceHub;
  readonly journal: JournalStorage;
  constructor(
    bindings: Binding[],
    visible: (session: { cwd: string }) => boolean,
    hub: DeviceHub,
    journal: JournalStoreInput,
    options: PierServiceOptions = {},
  ) {
    super(bindings, visible, options);
    this.hub = hub;
    this.journal = asJournalStorage(journal);
  }
  quotaAttribution(id: string, quota: LocalQuotaService) {
    return readFederatedQuotaAttribution(this.hub, quota, id);
  }
  private async device(id: string) {
    const ref = parseRemote(id);
    if (!ref) throw new PierError('session_not_found', '会话不存在。', 404);
    const device = await this.hub.store.get(ref.device);
    if (!device) throw new PierError('session_not_found', '设备不存在或已解除配对。', 404);
    return { ...ref, info: device };
  }
  private decorate(
    device: import('./storage/types.ts').PairedDevice,
    s: Session,
    unavailableAgents?: ReadonlySet<Agent>,
  ): Session {
    const online = this.hub.online(device.id);
    // A P2 warning (e.g. CLI not installed) still leaves historical sessions
    // readable, and an offline device already reports its offline state rather
    // than stale pre-disconnect source errors.
    const sourceUnavailable =
      online &&
      (unavailableAgents
        ? unavailableAgents.has(s.agent)
        : device.issues.some(
            (issue) =>
              issue.agent === s.agent &&
              normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
          ));
    return {
      ...s,
      id: remoteSession(device.id, s.id),
      activity: online && !sourceUnavailable ? s.activity : { state: 'unknown' },
      device: {
        id: device.id,
        name: device.name,
        online,
        ...(device.maintenance && { maintenance: device.maintenance }),
        ...(sourceUnavailable && { sourceUnavailable: true }),
        ...(device.lastSeen && { lastSeen: device.lastSeen }),
      },
    };
  }
  override async list(): Promise<SessionList> {
    return this.mergeCatalogAsync(await this.localList());
  }
  async mergeCatalogAsync(local: SessionList): Promise<SessionList> {
    const devices = await this.hub.store.list();
    if (devices.length === 0) return local;
    const remote: Session[] = [];
    const remoteIssues: SessionList['issues'] = [];
    for (const device of devices) {
      const online = this.hub.online(device.id);
      const unavailableAgents = online
        ? new Set(
            device.issues
              .filter(
                (issue) => normalizeSourceIssueSeverity(issue.code, issue.severity) === 'error',
              )
              .map((issue) => issue.agent),
          )
        : undefined;
      for (const s of device.sessions) {
        remote.push(this.decorate(device, s, unavailableAgents));
      }
      if (online && device.issues.length > 0) {
        for (const issue of device.issues) {
          remoteIssues.push({
            ...issue,
            deviceId: device.id,
            message: `${device.name}: ${issue.message}`,
          });
        }
      }
    }
    const sessions =
      remote.length === 0
        ? local.sessions
        : [...local.sessions, ...remote].sort((a, b) =>
            a.updatedAt !== b.updatedAt
              ? a.updatedAt < b.updatedAt
                ? 1
                : -1
              : a.id.localeCompare(b.id),
          );
    const issues = remoteIssues.length === 0 ? local.issues : [...local.issues, ...remoteIssues];
    return sessions === local.sessions && issues === local.issues
      ? local
      : { ...local, sessions, issues };
  }
  override mergeCatalog(_local: SessionList): SessionList {
    throw new Error('Use mergeCatalogAsync() on FederatedService with async storage');
  }
  async visibleRecordAsync(id: string, cwd: string): Promise<boolean> {
    const ref = parseRemote(id);
    if (!ref) return super.visibleRecord(id, cwd);
    return (
      (await this.hub.store.get(ref.device))?.sessions.some(
        (s) => s.id === ref.session && s.cwd === cwd,
      ) === true
    );
  }
  override visibleRecord(id: string, cwd: string) {
    const ref = parseRemote(id);
    if (!ref) return super.visibleRecord(id, cwd);
    throw new Error('Use visibleRecordAsync() on FederatedService for remote sessions');
  }
  async authorizeRecordAsync(id: string, cwd: string): Promise<void> {
    if (!parseRemote(id)) return super.authorizeRecord(id, cwd);
    if (!(await this.visibleRecordAsync(id, cwd)))
      throw new PierError('session_not_found', '会话不存在。', 404);
  }
  override authorizeRecord(id: string, cwd: string) {
    if (!parseRemote(id)) return super.authorizeRecord(id, cwd);
    throw new Error('Use authorizeRecordAsync() on FederatedService for remote sessions');
  }
  override async observe(
    onChange: (id: string, change: NativeChange) => void,
    onError: (agent: Agent, error: unknown) => void,
  ) {
    return super.observe(onChange, onError);
  }
  override async read(id: string, options?: DetailReadOptions): Promise<Detail> {
    if (!parseRemote(id)) return super.read(id, options);
    const ref = await this.device(id);
    const data = detailSchema.parse(
      await this.hub.call(ref.device, 'read', {
        id: ref.session,
        ...(this.hub.supportsHistoryWindows(ref.device) &&
          options?.recentTurns !== undefined && { recentTurns: options.recentTurns }),
        ...(this.hub.supportsLazyToolBodies(ref.device) &&
          options?.toolBodies && { toolBodies: options.toolBodies }),
      }),
    ) as unknown as Detail;
    if (data.session.id !== ref.session)
      throw new PierError('source_identity_mismatch', '远程设备返回了其他会话。', 502);
    return { ...data, session: this.decorate(ref.info, data.session) };
  }
  override async readHistory(id: string, options: HistoryRequest): Promise<HistoryPage> {
    if (!parseRemote(id)) return super.readHistory(id, options);
    const ref = await this.device(id);
    const page = historyPageSchema.parse(
      await this.hub.call(ref.device, 'history', {
        id: ref.session,
        before: options.before,
        turns: options.turns,
        ...(this.hub.supportsLazyToolBodies(ref.device) &&
          options.toolBodies && { toolBodies: options.toolBodies }),
      }),
    ) as HistoryPage;
    if (page.sessionId !== ref.session)
      throw new PierError('source_identity_mismatch', '远程设备返回了其他会话。', 502);
    return { ...page, sessionId: id };
  }
  override async readToolBody(id: string, ref: ToolBodyRef) {
    if (!parseRemote(id)) return super.readToolBody(id, ref);
    const { device, session } = await this.device(id);
    return toolBodySchema.parse(await this.hub.call(device, 'toolBody', { id: session, ref }));
  }
  async remoteLive(id: string): Promise<LiveConversation> {
    const ref = await this.device(id);
    const data = liveSchema.parse(await this.hub.call(ref.device, 'live', { id: ref.session }));
    if (data.sessionId !== ref.session)
      throw new PierError('source_identity_mismatch', '远程设备返回了其他会话。', 502);
    return { ...data, sessionId: id };
  }
  override async replyModels(id: string, options: ModelCatalogOptions = {}) {
    if (!parseRemote(id)) return super.replyModels(id, options);
    const { device, session } = await this.device(id);
    return fetchRemoteReplyModels(this.hub, device, session, options.refresh);
  }
  override async sessionPermissionModes(id: string) {
    if (!parseRemote(id)) return super.sessionPermissionModes(id);
    const ref = await this.device(id);
    return this.hub.call<Awaited<ReturnType<PierService['sessionPermissionModes']>>>(
      ref.device,
      'permissions',
      { id: ref.session },
    );
  }
  override async setSessionPermissionMode(id: string, mode: string) {
    if (!parseRemote(id)) return super.setSessionPermissionMode(id, mode);
    const ref = await this.device(id);
    return this.hub.call<{ permissionMode: string }>(ref.device, 'setPermissionMode', {
      id: ref.session,
      mode,
    });
  }
  async remoteRuntimes(deviceId: string): Promise<RuntimeSource[]> {
    if (!(await this.hub.store.get(deviceId)))
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    const sources = this.hub.pierCreationSources(deviceId);
    const reportedWires = this.hub.runtimeWireApis(deviceId);
    const reportedBoundCwds = this.hub.runtimeBoundCwds(deviceId);
    const supportsControls = this.hub.supportsCreationControls(deviceId);
    const defaultWireFor = (agent: Agent): readonly ProviderWireApi[] | undefined =>
      reportedWires?.[agent]?.length
        ? reportedWires[agent]
        : agent === 'codex'
          ? ['openai-responses']
          : agent === 'claude'
            ? ['anthropic-messages']
            : undefined;
    const agentCounts = new Map<string, number>();
    for (const source of sources)
      agentCounts.set(source.agent, (agentCounts.get(source.agent) ?? 0) + 1);
    return sources.map((source) => {
      const supportedWireApis = defaultWireFor(source.agent);
      return {
        id: source.agent,
        label: agentName(source.agent, source.label),
        canCreate: true,
        ...(agentCounts.get(source.agent) === 1 && { sourceBindingId: source.source }),
        ...(supportsControls && { canListModels: true }),
        ...(supportsControls && supportedWireApis?.length && { canFork: true }),
        ...(supportedWireApis?.length && { supportedWireApis }),
        ...(reportedBoundCwds?.[source.agent] && { boundCwd: reportedBoundCwds[source.agent] }),
      };
    });
  }
  async remoteCreateModels(
    deviceId: string,
    agent: Agent,
    cwd?: string,
    provider?: string,
    options: ModelCatalogOptions = {},
  ): Promise<ReplyModels> {
    return fetchRemoteCreateModels(this.hub, deviceId, agent, cwd, provider, options);
  }
  async remotePermissionModes(deviceId: string, agent: Agent): Promise<PermissionMode[]> {
    const info = await this.hub.store.get(deviceId);
    if (!info) throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    if (!this.hub.online(deviceId))
      throw new PierError('device_offline', '设备未连接，无法读取权限模式。', 503);
    if (this.hub.supportsCreationControls(deviceId)) {
      return this.hub.call<PermissionMode[]>(deviceId, 'permissionModes', { agent });
    }
    const sample = info.sessions.find((s) => s.agent === agent);
    if (!sample) return [];
    try {
      return await this.hub.call<PermissionMode[]>(deviceId, 'permissions', { id: sample.id });
    } catch {
      return [];
    }
  }
  async remoteProviders(deviceId: string, wireApi?: ProviderWireApi): Promise<ProviderProfile[]> {
    if (!(await this.hub.store.get(deviceId)))
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    if (!this.hub.online(deviceId) || !this.hub.supportsCreationControls(deviceId)) {
      return [
        {
          id: nativeProviderId,
          label: '原生（默认）',
          mode: 'native',
          hasCredentials: true,
        },
      ];
    }
    return this.hub.call<ProviderProfile[]>(deviceId, 'providers', wireApi ? { wireApi } : {});
  }
  async remoteProviderDefaults(deviceId: string): Promise<ProviderDefaults> {
    if (!(await this.hub.store.get(deviceId)))
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    if (!this.hub.online(deviceId) || !this.hub.supportsCreationControls(deviceId)) {
      return {};
    }
    try {
      return await this.hub.call<ProviderDefaults>(deviceId, 'providerDefaults', {});
    } catch (error) {
      if (error instanceof PierError && error.status === 502) return {};
      throw error;
    }
  }
  async remoteSetProviderDefault(
    deviceId: string,
    wireApi: ProviderWireApi,
    providerId: string | null,
  ): Promise<ProviderDefaults> {
    if (!(await this.hub.store.get(deviceId)))
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    if (!this.hub.online(deviceId))
      throw new PierError('device_offline', '设备未连接，无法设置默认模型通道。', 503);
    if (!this.hub.supportsCreationControls(deviceId)) {
      throw new PierError(
        'node_upgrade_required',
        '目标远程节点版本较低，升级该设备上的 Pier 后即可设置默认模型通道。',
        409,
      );
    }
    return this.hub.call<ProviderDefaults>(deviceId, 'setProviderDefault', { wireApi, providerId });
  }
  async remoteProviderModels(
    deviceId: string,
    providerId: string,
    refresh = false,
  ): Promise<ReplyModels> {
    return fetchRemoteProviderModels(this.hub, deviceId, providerId, refresh);
  }
  async remoteFork(
    id: string,
    input: {
      text?: string;
      images?: ReplyImage[];
      settings?: ReplySettings;
      pierMcp?: PierMcpAccess;
      maxPermissionMode?: string;
      requestId: string;
    },
  ): Promise<Receipt> {
    const ref = await this.device(id);
    if (!this.hub.online(ref.device))
      throw new PierError('device_offline', '设备未连接，无法 Fork 远程会话。', 503);
    if (!this.hub.supportsCreationControls(ref.device)) {
      throw new PierError(
        'node_upgrade_required',
        '目标远程节点版本较低，请升级该设备上的 Pier 后即可远程 Fork 切换通道。',
        409,
      );
    }
    if (await this.journal.hasOperation(input.requestId))
      throw new PierError('request_conflict', '这个请求标识已用于本机操作。', 409);
    const normalizedSettings = normalizeReplySettings(input.settings);
    const wireInput = {
      ...input,
      ...(normalizedSettings ? { settings: normalizedSettings } : { settings: undefined }),
    };
    if (!normalizedSettings) delete wireInput.settings;
    // The node records the fork operation under the pre-assigned child session
    // `<source-prefix>.<requestId>` (see prepareFork); the route must match that
    // fact for remoteOperation's identity check and security reconciliation.
    const dot = ref.session.lastIndexOf('.');
    const childSession = dot > 0 ? `${ref.session.slice(0, dot)}.${input.requestId}` : ref.session;
    const receipt = await this.hub.call<Receipt>(
      ref.device,
      'fork',
      { id: ref.session, ...wireInput },
      () =>
        this.hub.store.registerOperation(
          input.requestId,
          ref.device,
          childSession,
          'fork',
          wireInput,
        ),
    );
    return {
      ...receipt,
      ...(receipt.sessionId && { sessionId: remoteSession(ref.device, receipt.sessionId) }),
    };
  }
  override async readHtml(id: string, key: string) {
    if (!parseRemote(id)) return super.readHtml(id, key);
    const ref = await this.device(id);
    return (await this.hub.call<{ html: string }>(ref.device, 'html', { id: ref.session, key }))
      .html;
  }
  override async readImage(id: string, key: string) {
    if (!parseRemote(id)) return super.readImage(id, key);
    const ref = await this.device(id);
    const result = await this.hub.call<{ data: string }>(ref.device, 'image', {
      id: ref.session,
      key,
    });
    if (typeof result.data !== 'string' || result.data.length > 34_000_000)
      throw new PierError('image_too_large', '远程图片超过大小限制。', 413);
    return new Uint8Array(Buffer.from(result.data, 'base64'));
  }
  override async readArtifact(id: string, filePath: string): Promise<SessionArtifact> {
    if (!parseRemote(id)) return super.readArtifact(id, filePath);
    const ref = await this.device(id);
    if (!this.hub.online(ref.device))
      throw new PierError('device_offline', '设备未连接，无法预览远程产物。', 503);
    if (!this.hub.supportsArtifacts(ref.device)) {
      throw new PierError(
        'artifact_unsupported',
        '目标远程节点版本较低，暂不支持 file:// 产物安全预览，请升级该设备上的 Pier。',
        501,
      );
    }
    return sessionArtifactSchema.parse(
      await this.hub.call<SessionArtifact>(ref.device, 'readArtifact', {
        id: ref.session,
        path: filePath,
      }),
    );
  }
  override async inspectApprovals(id: string) {
    if (!parseRemote(id)) return super.inspectApprovals(id);
    const ref = await this.device(id);
    return this.hub.call<Awaited<ReturnType<PierService['inspectApprovals']>>>(
      ref.device,
      'inspect',
      { id: ref.session },
    );
  }
  async remoteOperation(requestId: string): Promise<Operation | undefined> {
    const route = await this.hub.store.operationRoute(requestId);
    if (!route) return;
    let op: Operation;
    try {
      op = await this.hub.call<Operation>(route.device, 'operation', { requestId });
    } catch (error) {
      if (error instanceof PierError && error.code === 'operation_not_found')
        throw new PierError('delivery_unknown', '远程设备尚未确认此操作，请核对原会话。', 409);
      throw error;
    }
    if (op.sessionId !== route.session)
      throw new PierError('source_identity_mismatch', '操作回执不属于目标会话。', 502);
    return {
      ...op,
      sessionId: remoteSession(route.device, route.session),
      ...(op.receipt?.sessionId && {
        receipt: { ...op.receipt, sessionId: remoteSession(route.device, op.receipt.sessionId) },
      }),
    };
  }
  async createRemoteSession(
    device: string,
    input: CollaborativeCreation & RemoteCreationSecurity,
  ): Promise<Receipt> {
    if (!(await this.hub.store.get(device)))
      throw new PierError('device_not_found', '设备不存在或已解除配对。', 404);
    if (!this.hub.online(device))
      throw new PierError('device_offline', '设备未连接，无法新建会话。', 503);
    const { agent, requestId, settings: rawSettings, ...rest } = input;
    const settings = normalizeReplySettings(rawSettings);
    const hasSettings =
      !!settings &&
      Object.values(settings).some((value) =>
        Array.isArray(value) ? value.length > 0 : value !== undefined && value !== '',
      );
    if (hasSettings && !this.hub.supportsCreationControls(device)) {
      throw new PierError(
        'node_upgrade_required',
        '目标远程节点版本较低，请升级该设备上的 Pier 后即可在新建时指定模型、通道或权限模式（保留默认设置可直接创建）。',
        409,
      );
    }
    const payload = {
      agent,
      requestId,
      ...rest,
      ...(hasSettings && { settings }),
    };
    const binding = this.hub.pierCreationSources(device).find((item) => item.agent === agent);
    if (!binding)
      throw new PierError('create_unavailable', '此设备的所选来源暂不支持新建 MCP 会话。', 409);
    if (await this.journal.hasOperation(requestId))
      throw new PierError('request_conflict', '这个请求标识已用于本机操作。', 409);
    const session = binding.source + '.' + requestId;
    const receipt = await this.hub.call<Receipt>(device, 'create', { ...payload, session }, () =>
      this.hub.store.registerOperation(requestId, device, session, 'create', payload),
    );
    const id = receipt.sessionId;
    if (id !== binding.source + '.' + receipt.nativeId || !localSessionId.safeParse(id).success)
      throw new PierError('source_identity_mismatch', '设备未返回有效的新会话身份。', 502);
    return { ...receipt, sessionId: remoteSession(device, id) };
  }
  async dispatchRemote(
    id: string,
    kind: 'message' | 'interrupt' | 'approval' | 'question',
    requestId: string,
    payload: object,
    sendPolicy?: z.input<typeof sendPolicySchema>,
  ) {
    const ref = await this.device(id);
    if (await this.journal.hasOperation(requestId))
      throw new PierError('request_conflict', '这个请求标识已用于本机操作。', 409);
    const method = kind === 'message' ? 'send' : kind === 'approval' ? 'decision' : kind;
    // Legacy routes cannot distinguish explicit from injected permissions.
    // Mark only a caller's choice, solely in the Hub's registration digest.
    const identity =
      kind === 'message' && sendPolicy && !sendPolicy.inheritedPermissionMode
        ? { ...payload, explicitPermission: true }
        : payload;
    const params = { id: ref.session, requestId, ...payload, ...(sendPolicy && { sendPolicy }) };
    return this.hub.call(ref.device, method, params, () =>
      this.hub.store.registerOperation(requestId, ref.device, ref.session, kind, identity),
    );
  }
  remoteDevicePlugins(deviceId: string): readonly PierDevicePluginDescriptor[] {
    return this.hub.devicePlugins(deviceId);
  }
  remoteDeviceCapabilities(deviceId: string): PierDeviceCapabilities {
    return this.hub.deviceCapabilities(deviceId);
  }
  callRemoteDevicePlugin<T = unknown>(
    deviceId: string,
    input: {
      pluginId: string;
      callerPluginId: string;
      method: string;
      params?: unknown;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<T> {
    return this.hub.callPlugin<T>(deviceId, input);
  }
  openRemoteDeviceStream(
    deviceId: string,
    input: {
      pluginId: string;
      callerPluginId: string;
      streamType: string;
      params?: Record<string, unknown>;
      maxBufferedBytes?: number;
      idleTimeoutMs?: number;
      connectTimeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<PierDeviceStream> {
    return this.hub.openDeviceStream(deviceId, input);
  }
}
