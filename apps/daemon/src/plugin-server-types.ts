import type { FastifyRequest } from 'fastify';
import type {
  AttentionItem,
  CapabilityAvailabilitySnapshot,
  CapabilityOverviewResponse,
  ChannelOverviewResponse,
  ExtensionSummaryResponse,
  QuotaOverviewItem,
  ScheduleOverviewResponse,
  SessionList,
  SessionTopologyInfo,
  SessionTopologyOverview,
  UsageOverviewResponse,
} from '@ai-pier/core';
import type {
  CallDevicePluginOptions,
  ConsumedPluginStreamTicket,
  DefaultPermissionModeResolver,
  DispatchProfileOverrideContext,
  DispatchProfileOverrideProvider,
  DispatchProfileOverrideResult,
  ExecuteSessionSuccessionInput,
  ExecuteSessionSuccessionResult,
  InspectSessionSuccessionInput,
  InspectSessionSuccessionResult,
  IssuedPluginStreamTicket,
  ListDevicesOptions,
  LogicalTargetResolver,
  OpenDeviceStreamOptions,
  PierDeviceStream,
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PierPluginWebSocketHandler,
  PluginAttentionContext,
  PluginAttentionFilter,
  PluginAttentionProvider,
  PluginCapabilityReadOptions,
  PluginChannelOverviewProvider,
  PluginEventInput,
  PluginExtensionSummaryProvider,
  PluginPrincipal,
  PluginProviderExtensionContribution,
  PluginQuotaOverviewProvider,
  PluginResourceAction,
  PluginResourceDescriptor,
  PluginRouteDispatchCheckInput,
  PluginRouteOptions,
  PluginRouteResolveInput,
  PluginRoutingScopeAuthorizer,
  PluginScheduleOverviewProvider,
  PluginSessionAction,
  PluginSessionTopologyProvider,
  PluginStreamTicketOptions,
  PluginUsageOverviewProvider,
  PluginWebSocketHandle,
  PluginWebSocketOptions,
  PluginWorkspaceRole,
  SessionCreationHook,
  SessionGroupSwitchHook,
  SessionAutomationProtection,
  SessionProtectionProvider,
  SessionHealthProvider,
  SessionHealthSnapshot,
  SessionSuccessionAdapter,
  SessionSuccessionCandidate,
  SessionSuccessionVerificationReceipt,
  SessionSuccessionVerifier,
  SessionSuccessionVerifyInput,
  SessionTargetResolution,
  SessionTargetResolver,
  TrustedCallerSession,
} from '@ai-pier/core/plugin';

export interface PluginServerOptions {
  publicBasePath?: string;
  trustForwardedPrefix?: boolean;
}

export type PluginServerHost = Omit<
  PierPluginServerHost,
  | 'onAgentToolCall'
  | 'registerAgentTool'
  | 'createSession'
  | 'registerRoutes'
  | 'registerWebSocket'
  | 'issueStreamTicket'
  | 'consumeStreamTicket'
  | 'listDevices'
  | 'getWorkspaceRole'
  | 'callDevicePlugin'
  | 'openDeviceStream'
  | 'getRequestPrincipal'
  | 'authorizeResource'
  | 'authorizeSession'
  | 'listSessionsForRequest'
  | 'registerAttentionProvider'
  | 'registerAttentionFilter'
  | 'listAttention'
  | 'registerSessionTopologyProvider'
  | 'readSessionTopology'
  | 'registerSessionProtectionProvider'
  | 'readSessionProtection'
  | 'readSessionTopologyOverview'
  | 'readCapabilityAvailability'
  | 'readCapabilityOverview'
  | 'registerScheduleOverviewProvider'
  | 'readScheduleOverview'
  | 'registerChannelOverviewProvider'
  | 'readChannelOverview'
  | 'registerUsageOverviewProvider'
  | 'readUsageOverview'
  | 'registerExtensionSummaryProvider'
  | 'readExtensionSummaries'
  | 'registerSessionTargetResolver'
  | 'resolveSessionTarget'
  | 'registerSessionHealthProvider'
  | 'readSessionHealth'
  | 'registerSessionSuccessionAdapter'
  | 'listSuccessionCandidates'
  | 'executeSessionSuccession'
  | 'inspectSessionSuccession'
  | 'registerSessionSuccessionVerifier'
  | 'verifySessionSuccession'
  | 'registerSessionGroupSwitchHook'
  | 'registerLogicalTargetResolver'
  | 'registerDispatchProfileOverrideProvider'
  | 'resolveDispatchProfileOverride'
  | 'registerQuotaOverviewProvider'
  | 'readQuotaOverview'
  | 'registerProviderExtension'
  | 'notifyProvidersChanged'
  | 'readSessionReadCursors'
  | 'markSessionsRead'
  | 'registerRoutingScopeAuthorizer'
  | 'resolveRoute'
  | 'assertDispatchRouteAllowed'
  | 'emitPluginEvent'
  | 'options'
> &
  Required<Pick<PierPluginServerHost, 'onPluginEvent'>>;

export interface PluginHostBindings {
  registerSessionCreationHook(pluginId: string, hook: SessionCreationHook): void;
  registerDefaultPermissionModeResolver(
    pluginId: string,
    resolver: DefaultPermissionModeResolver,
  ): void;
  registerQuotaOverviewProvider(pluginId: string, provider: PluginQuotaOverviewProvider): void;
  registerProviderExtension?(
    pluginId: string,
    contribution: PluginProviderExtensionContribution,
  ): () => void;
  notifyProvidersChanged?(pluginId: string, providerId?: string): void;
  readQuotaOverview(options?: {
    request?: unknown;
    deviceId?: string;
  }): Promise<readonly QuotaOverviewItem[]>;
  readSessionReadCursors(options?: {
    principalId?: string;
    sessionIds?: readonly string[];
  }): Promise<Record<string, string>>;
  markSessionsRead(
    sessionIds: readonly string[],
    options?: { principalId?: string; readAt?: string },
  ): Promise<Record<string, string>>;
  registerRoutingScopeAuthorizer(pluginId: string, authorizer: PluginRoutingScopeAuthorizer): void;
  resolveRoute(
    request: unknown,
    input: PluginRouteResolveInput,
  ): Promise<import('@ai-pier/core/routing').RoutingDecision>;
  assertDispatchRouteAllowed(request: unknown, input: PluginRouteDispatchCheckInput): Promise<void>;
  createSession(
    pluginId: string,
    input: Parameters<PierPluginServerHost['createSession']>[0],
  ): ReturnType<PierPluginServerHost['createSession']>;
  getTrustedCallerSession(request: unknown): TrustedCallerSession | undefined;
  readCreatedSessionId(pluginId: string, requestId: string): string | undefined;
  registerRoutes(
    pluginId: string,
    register: (api: unknown) => void,
    options?: PluginRouteOptions,
  ): void;
  registerWebSocket(
    pluginId: string,
    path: string,
    handler: PierPluginWebSocketHandler,
    options?: PluginWebSocketOptions,
  ): PluginWebSocketHandle;
  issueStreamTicket(
    pluginId: string,
    options?: PluginStreamTicketOptions,
  ): IssuedPluginStreamTicket;
  consumeStreamTicket(pluginId: string, ticket: string): ConsumedPluginStreamTicket | undefined;
  listDevices(options?: ListDevicesOptions): Promise<PierPluginDeviceInfo[]>;
  getWorkspaceRole(): Promise<PluginWorkspaceRole>;
  callDevicePlugin<TResult = unknown>(
    callerPluginId: string,
    deviceId: string,
    pluginId: string,
    method: string,
    params?: unknown,
    options?: CallDevicePluginOptions,
  ): Promise<TResult>;
  openDeviceStream(
    callerPluginId: string,
    deviceId: string,
    options: OpenDeviceStreamOptions,
  ): Promise<PierDeviceStream>;
  getRequestPrincipal(request: unknown): PluginPrincipal | undefined;
  authorizeResource(
    pluginId: string,
    request: unknown,
    action: PluginResourceAction,
    resource: PluginResourceDescriptor,
  ): Promise<boolean>;
  authorizeSession(
    request: unknown,
    action: PluginSessionAction,
    sessionId: string,
  ): Promise<boolean>;
  listSessionsForRequest(request: unknown): Promise<SessionList>;
  registerAttentionProvider(pluginId: string, provider: PluginAttentionProvider): void;
  registerAttentionFilter(pluginId: string, filter: PluginAttentionFilter): void;
  listAttention(ctx?: PluginAttentionContext): Promise<readonly AttentionItem[]>;
  registerSessionTopologyProvider(
    pluginId: string,
    provider: PluginSessionTopologyProvider,
  ): () => void;
  readSessionTopology(
    options?: PluginCapabilityReadOptions,
  ): Promise<ReadonlyMap<string, SessionTopologyInfo>>;
  registerSessionProtectionProvider(
    pluginId: string,
    provider: SessionProtectionProvider,
  ): () => void;
  readSessionProtection(
    sessionId: string,
    options?: { excludePluginId?: string },
  ): Promise<SessionAutomationProtection>;
  hasOtherSessionProtectionProviders(pluginId: string): boolean;
  readSessionTopologyOverview(
    options?: PluginCapabilityReadOptions,
  ): Promise<SessionTopologyOverview>;
  readCapabilityAvailability(principal?: PluginPrincipal): CapabilityAvailabilitySnapshot;
  readCapabilityOverview(
    options?: PluginCapabilityReadOptions,
  ): Promise<CapabilityOverviewResponse>;
  registerScheduleOverviewProvider(
    pluginId: string,
    provider: PluginScheduleOverviewProvider,
  ): () => void;
  readScheduleOverview(options?: PluginCapabilityReadOptions): Promise<ScheduleOverviewResponse>;
  registerChannelOverviewProvider(
    pluginId: string,
    provider: PluginChannelOverviewProvider,
  ): () => void;
  readChannelOverview(options?: PluginCapabilityReadOptions): Promise<ChannelOverviewResponse>;
  registerUsageOverviewProvider(
    pluginId: string,
    provider: PluginUsageOverviewProvider,
  ): () => void;
  readUsageOverview(options?: PluginCapabilityReadOptions): Promise<UsageOverviewResponse>;
  registerExtensionSummaryProvider(
    pluginId: string,
    provider: PluginExtensionSummaryProvider,
  ): () => void;
  readExtensionSummaries(options?: PluginCapabilityReadOptions): Promise<ExtensionSummaryResponse>;
  registerSessionTargetResolver(pluginId: string, resolver: SessionTargetResolver): void;
  resolveSessionTarget(sessionId: string): Promise<SessionTargetResolution | undefined>;
  registerSessionHealthProvider(pluginId: string, provider: SessionHealthProvider): void;
  readSessionHealth(sessionId: string): Promise<SessionHealthSnapshot | undefined>;
  registerSessionSuccessionAdapter(pluginId: string, adapter: SessionSuccessionAdapter): void;
  listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]>;
  executeSessionSuccession(
    input: ExecuteSessionSuccessionInput,
  ): Promise<ExecuteSessionSuccessionResult>;
  inspectSessionSuccession(
    input: InspectSessionSuccessionInput,
  ): Promise<InspectSessionSuccessionResult>;
  registerSessionSuccessionVerifier(pluginId: string, verifier: SessionSuccessionVerifier): void;
  verifySessionSuccession(
    input: SessionSuccessionVerifyInput,
  ): Promise<SessionSuccessionVerificationReceipt>;
  registerSessionGroupSwitchHook(pluginId: string, hook: SessionGroupSwitchHook): () => void;
  registerLogicalTargetResolver(
    pluginId: string,
    prefix: string,
    resolver: LogicalTargetResolver,
  ): () => void;
  registerDispatchProfileOverrideProvider(
    pluginId: string,
    provider: DispatchProfileOverrideProvider,
  ): () => void;
  resolveDispatchProfileOverride(
    ctx: DispatchProfileOverrideContext,
  ): Promise<DispatchProfileOverrideResult | undefined>;
  emitPluginEvent(pluginId: string, event: PluginEventInput): void;
  forwardInternalAuth(req: FastifyRequest): {
    headers: Record<string, string>;
    cleanup?: () => void;
  };
  beginPluginRegistration?(pluginId: string): () => void;
}

export function createPluginCapabilityHostMethods(
  pluginId: string,
  bindings: PluginHostBindings,
  track: (cleanup: () => void) => () => void,
) {
  return {
    registerSessionTopologyProvider(provider: PluginSessionTopologyProvider) {
      track(bindings.registerSessionTopologyProvider(pluginId, provider));
    },
    readSessionTopology: (options?: PluginCapabilityReadOptions) =>
      bindings.readSessionTopology(options),
    readSessionTopologyOverview: (options?: PluginCapabilityReadOptions) =>
      bindings.readSessionTopologyOverview(options),
    readCapabilityAvailability: (principal?: PluginPrincipal) =>
      bindings.readCapabilityAvailability(principal),
    readCapabilityOverview: (options?: PluginCapabilityReadOptions) =>
      bindings.readCapabilityOverview(options),
    registerScheduleOverviewProvider(provider: PluginScheduleOverviewProvider) {
      track(bindings.registerScheduleOverviewProvider(pluginId, provider));
    },
    readScheduleOverview: (options?: PluginCapabilityReadOptions) =>
      bindings.readScheduleOverview(options),
    registerChannelOverviewProvider(provider: PluginChannelOverviewProvider) {
      track(bindings.registerChannelOverviewProvider(pluginId, provider));
    },
    readChannelOverview: (options?: PluginCapabilityReadOptions) =>
      bindings.readChannelOverview(options),
    registerUsageOverviewProvider(provider: PluginUsageOverviewProvider) {
      track(bindings.registerUsageOverviewProvider(pluginId, provider));
    },
    readUsageOverview: (options?: PluginCapabilityReadOptions) =>
      bindings.readUsageOverview(options),
    registerExtensionSummaryProvider(provider: PluginExtensionSummaryProvider) {
      track(bindings.registerExtensionSummaryProvider(pluginId, provider));
    },
    readExtensionSummaries: (options?: PluginCapabilityReadOptions) =>
      bindings.readExtensionSummaries(options),
  };
}

export function createPluginSuccessionHostMethods(pluginId: string, bindings: PluginHostBindings) {
  return {
    registerSessionTargetResolver(resolver: SessionTargetResolver) {
      bindings.registerSessionTargetResolver(pluginId, resolver);
    },
    resolveSessionTarget(sessionId: string) {
      return bindings.resolveSessionTarget(sessionId);
    },
    registerSessionHealthProvider(provider: SessionHealthProvider) {
      bindings.registerSessionHealthProvider(pluginId, provider);
    },
    readSessionHealth(sessionId: string) {
      return bindings.readSessionHealth(sessionId);
    },
    registerSessionSuccessionAdapter(adapter: SessionSuccessionAdapter) {
      bindings.registerSessionSuccessionAdapter(pluginId, adapter);
    },
    listSuccessionCandidates() {
      return bindings.listSuccessionCandidates();
    },
    executeSessionSuccession(input: ExecuteSessionSuccessionInput) {
      return bindings.executeSessionSuccession(input);
    },
    inspectSessionSuccession(input: InspectSessionSuccessionInput) {
      return bindings.inspectSessionSuccession(input);
    },
    registerSessionSuccessionVerifier(verifier: SessionSuccessionVerifier) {
      bindings.registerSessionSuccessionVerifier(pluginId, verifier);
    },
    verifySessionSuccession(input: SessionSuccessionVerifyInput) {
      return bindings.verifySessionSuccession(input);
    },
  };
}
