import { timingSafeEqual } from 'node:crypto';
import { Ajv } from 'ajv';
import { Ajv2020 } from 'ajv/dist/2020.js';
import formats from 'ajv-formats';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError, replyImageLimits, type PierMcpAccess } from '@ai-pier/core';
import {
  pluginToolNamePattern,
  type CallDevicePluginOptions,
  type ConsumedPluginStreamTicket,
  type DefaultPermissionModeResolver,
  type IssuedPluginStreamTicket,
  type ListDevicesOptions,
  type OpenDeviceStreamOptions,
  type PierDeviceStream,
  type PierPlugin,
  type PierPluginDeviceInfo,
  type PierPluginSummary,
  type PierPluginServerHost,
  type PierPluginWebSocketHandler,
  type PluginAgentToolDescriptor,
  type PluginAgentToolDefinition,
  reservedMcpMetaToolNames,
  type PluginAttentionContext,
  type PluginAttentionProvider,
  type PluginEventInput,
  type PluginPrincipal,
  type PluginProviderExtensionContribution,
  type PluginQuotaOverviewProvider,
  type PluginResourceAction,
  type PluginResourceDescriptor,
  type PluginRouteDispatchCheckInput,
  type PluginRouteOptions,
  type PluginRouteResolveInput,
  type PluginRoutingScopeAuthorizer,
  type PluginSessionAction,
  type PluginSessionTopologyProvider,
  type PluginStreamTicketOptions,
  type PluginWebSocketHandle,
  type PluginWebSocketOptions,
  type PluginWorkspaceRole,
  type SessionCreationHook,
  type SessionHealthProvider,
  type SessionHealthSnapshot,
  type SessionSuccessionAdapter,
  type SessionSuccessionCandidate,
  type SessionSuccessionVerificationReceipt,
  type SessionSuccessionVerifier,
  type SessionSuccessionVerifyInput,
  type SessionTargetResolution,
  type SessionTargetResolver,
  type SessionTopologyInfo,
  type TrustedCallerSession,
  type ExecuteSessionSuccessionInput,
  type ExecuteSessionSuccessionResult,
} from '@ai-pier/core/plugin';
import type { AttentionItem, QuotaOverviewItem, SessionList } from '@ai-pier/core';
import { agentToolInputs, readTools } from './agent-tools.ts';
import { normalizePublicBasePath } from './config.ts';
import {
  authorizedAsset,
  isSecureAssetRequest,
  pluginAssetRoot as assetRoot,
  pluginAssetRoutes as assetRoutes,
  resolveCookieBasePath,
  signAssetExpiry,
  type PluginAssetScope,
} from './plugin-asset-auth.ts';
import { agentToolCalls, pluginSubscriptions } from './plugin-observers.ts';
import { sendCompressedPluginAsset } from './server/web-static.ts';
import {
  formatPluginRemediationHint,
  isBuiltinGroupingPlugin,
  pluginConflictFailure,
  validatePlugin,
  type PluginLoadFailure,
} from './plugins.ts';

export { authorizedAsset, normalizePublicBasePath, type PluginAssetScope };

export interface PluginServerOptions {
  publicBasePath?: string;
  trustForwardedPrefix?: boolean;
}
function mode(access: unknown): PierMcpAccess {
  if (access === undefined) return 'read-write';
  if (access === 'read' || access === 'read-write') return access;
  throw new PierError('invalid_request', 'Invalid tool access', 400);
}

// Never pass unregistered names from the request path or body to observers.
function builtinIdentity(name: unknown) {
  if (typeof name !== 'string' || !Object.hasOwn(agentToolInputs, name)) return;
  const access: PierMcpAccess = readTools.has(name) ? 'read' : 'read-write';
  return { toolName: name, access };
}

function checkTool(tool: PluginAgentToolDefinition) {
  if (
    typeof tool.name !== 'string' ||
    !pluginToolNamePattern.test(tool.name) ||
    typeof tool.handler !== 'function' ||
    !tool.title ||
    !tool.description ||
    !['read', 'read-write'].includes(tool.access) ||
    (tool.exposure !== undefined && tool.exposure !== 'eager' && tool.exposure !== 'deferred') ||
    tool.inputSchema?.type !== 'object'
  )
    throw new Error('Invalid plugin tool definition');
  const Validator =
    tool.inputSchema.$schema === 'https://json-schema.org/draft/2020-12/schema' ? Ajv2020 : Ajv;
  const validator = new Validator({ strictSchema: true, strictTypes: false });
  formats.default(validator);
  const validate = validator.compile(tool.inputSchema);
  if (tool.inputSchema.$async) throw new Error('Asynchronous JSON Schema is not supported');
  return validate;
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
  | 'listAttention'
  | 'registerSessionTopologyProvider'
  | 'readSessionTopology'
  | 'registerSessionTargetResolver'
  | 'resolveSessionTarget'
  | 'registerSessionHealthProvider'
  | 'readSessionHealth'
  | 'registerSessionSuccessionAdapter'
  | 'listSuccessionCandidates'
  | 'executeSessionSuccession'
  | 'registerSessionSuccessionVerifier'
  | 'verifySessionSuccession'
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
  listAttention(ctx?: PluginAttentionContext): Promise<readonly AttentionItem[]>;
  registerSessionTopologyProvider(pluginId: string, provider: PluginSessionTopologyProvider): void;
  readSessionTopology(): Promise<ReadonlyMap<string, SessionTopologyInfo>>;
  registerSessionTargetResolver(pluginId: string, resolver: SessionTargetResolver): void;
  resolveSessionTarget(sessionId: string): Promise<SessionTargetResolution | undefined>;
  registerSessionHealthProvider(pluginId: string, provider: SessionHealthProvider): void;
  readSessionHealth(sessionId: string): Promise<SessionHealthSnapshot | undefined>;
  registerSessionSuccessionAdapter(pluginId: string, adapter: SessionSuccessionAdapter): void;
  listSuccessionCandidates(): Promise<readonly SessionSuccessionCandidate[]>;
  executeSessionSuccession(
    input: ExecuteSessionSuccessionInput,
  ): Promise<ExecuteSessionSuccessionResult>;
  registerSessionSuccessionVerifier(pluginId: string, verifier: SessionSuccessionVerifier): void;
  verifySessionSuccession(
    input: SessionSuccessionVerifyInput,
  ): Promise<SessionSuccessionVerificationReceipt>;
  emitPluginEvent(pluginId: string, event: PluginEventInput): void;
  forwardInternalAuth(req: FastifyRequest): {
    headers: Record<string, string>;
    cleanup?: () => void;
  };
  beginPluginRegistration?(pluginId: string): () => void;
}

export function pluginServer(
  plugins: readonly PierPlugin[],
  token: string,
  options?: PluginServerOptions,
) {
  const staticBasePath = normalizePublicBasePath(options?.publicBasePath);
  const trustForwardedPrefix = options?.trustForwardedPrefix === true;
  const summaries: PierPluginSummary[] = [];
  let groupingPluginId: string | undefined;
  const failuresList: PluginLoadFailure[] = [];
  const assets = new Map<string, NonNullable<PierPlugin['web']>>();
  const userEnabledPlugins = new Set<string>();
  const tools = new Map<
    string,
    {
      pluginId: string;
      descriptor: PluginAgentToolDescriptor;
      handler: PluginAgentToolDefinition['handler'];
      validate: ReturnType<typeof checkTool>;
    }
  >();
  const calls = agentToolCalls();
  const closers: Array<{ id: string; unsubscribe(): void; close(): void | Promise<void> }> = [];
  return {
    async register(
      api: FastifyInstance,
      host: PluginServerHost,
      bindings: PluginHostBindings,
      requireAdmin: (req: object) => void,
      core: (input: unknown, req: FastifyRequest) => Promise<object>,
    ) {
      // Embedded hosts can supply plugins directly, bypassing the manifest loader.
      const active: PierPlugin[] = [];
      for (const plugin of plugins) {
        const candidateId =
          plugin && typeof plugin === 'object' && typeof plugin.id === 'string' && plugin.id.trim()
            ? plugin.id.trim()
            : undefined;
        let rollbackHost: (() => void) | undefined;
        const addedTools: string[] = [];
        const subscriptions = pluginSubscriptions(candidateId ?? '<inline>', api.log);
        let hadUserEnabled = false;
        let registeredId: string | undefined;
        try {
          await validatePlugin(plugin);
          const conflict = pluginConflictFailure(active, plugin);
          if (conflict) {
            failuresList.push(conflict);
            continue;
          }
          if (plugin.node !== undefined && typeof plugin.node !== 'function') {
            throw new Error('Invalid PierPlugin v1 node hook: ' + plugin.id);
          }
          const { id, name, version, description, scope, web } = plugin;
          if (summaries.some((s) => s.id === id)) throw new Error('Duplicate plugin: ' + id);
          registeredId = id;
          hadUserEnabled = userEnabledPlugins.has(id);
          rollbackHost = bindings.beginPluginRegistration?.(id);
          const base = assetRoot + encodeURIComponent(id) + '/web/';
          const capabilities: PierPluginSummary['capabilities'] = {
            routes: false,
            mcpTools: 0,
            cli: !!plugin.cli,
            web: !!web,
            skill: !!plugin.skill,
            ...(plugin.node && { node: true }),
          };
          const handle = await plugin.server?.({
            ...host,
            onPluginEvent(listener) {
              return subscriptions.track(
                host.onPluginEvent(subscriptions.isolate('onPluginEvent', listener)),
              );
            },
            onAgentToolCall(listener) {
              return subscriptions.track(
                calls.subscribe(subscriptions.isolate('onAgentToolCall', listener)),
              );
            },
            onEvent(listener) {
              return subscriptions.track(host.onEvent(listener));
            },
            onHumanSend(listener) {
              return subscriptions.track(host.onHumanSend(listener));
            },
            onHumanSendLifecycle(listener) {
              return subscriptions.track(host.onHumanSendLifecycle(listener));
            },
            registerSessionCreationHook(hook) {
              bindings.registerSessionCreationHook(id, hook);
            },
            registerDefaultPermissionModeResolver(resolver) {
              bindings.registerDefaultPermissionModeResolver(id, resolver);
            },
            registerQuotaOverviewProvider(provider) {
              bindings.registerQuotaOverviewProvider(id, provider);
            },
            registerProviderExtension(contribution) {
              if (!bindings.registerProviderExtension) {
                throw new PierError(
                  'unsupported_operation',
                  '当前宿主不支持动态注册模型通道扩展。',
                  501,
                );
              }
              return subscriptions.track(bindings.registerProviderExtension(id, contribution));
            },
            notifyProvidersChanged(providerId) {
              bindings.notifyProvidersChanged?.(id, providerId);
            },
            readQuotaOverview(options) {
              return bindings.readQuotaOverview(options);
            },
            readSessionReadCursors(options) {
              return bindings.readSessionReadCursors(options);
            },
            markSessionsRead(sessionIds, options) {
              return bindings.markSessionsRead(sessionIds, options);
            },
            registerRoutingScopeAuthorizer(authorizer) {
              bindings.registerRoutingScopeAuthorizer(id, authorizer);
            },
            resolveRoute(request, input) {
              return bindings.resolveRoute(request, input);
            },
            assertDispatchRouteAllowed(request, input) {
              return bindings.assertDispatchRouteAllowed(request, input);
            },
            createSession(input) {
              return bindings.createSession(id, input);
            },
            getTrustedCallerSession(request) {
              const caller = bindings.getTrustedCallerSession(request);
              return caller?.restrictedPluginId === id ? caller : undefined;
            },
            readCreatedSessionId(requestId) {
              return bindings.readCreatedSessionId(id, requestId);
            },
            onSessionCreated(listener) {
              return subscriptions.track(host.onSessionCreated(listener));
            },
            options: Object.freeze({}),
            registerRoutes(register, options) {
              capabilities.routes = true;
              if (options?.allowUserPrincipals) userEnabledPlugins.add(id);
              bindings.registerRoutes(id, register, options);
            },
            registerWebSocket(path, handler, options) {
              capabilities.websockets = true;
              if (options?.allowUserPrincipals) userEnabledPlugins.add(id);
              return bindings.registerWebSocket(id, path, handler, options);
            },
            issueStreamTicket(options) {
              return bindings.issueStreamTicket(id, options);
            },
            consumeStreamTicket(ticket) {
              return bindings.consumeStreamTicket(id, ticket);
            },
            listDevices(options) {
              return bindings.listDevices(options);
            },
            getWorkspaceRole() {
              return bindings.getWorkspaceRole();
            },
            callDevicePlugin(deviceId, pluginId, method, params, options) {
              return bindings.callDevicePlugin(id, deviceId, pluginId, method, params, options);
            },
            openDeviceStream(deviceId, options) {
              return bindings.openDeviceStream(id, deviceId, options);
            },
            getRequestPrincipal(request) {
              return bindings.getRequestPrincipal(request);
            },
            authorizeResource(request, action, resource) {
              return bindings.authorizeResource(id, request, action, resource);
            },
            authorizeSession(request, action, sessionId) {
              return bindings.authorizeSession(request, action, sessionId);
            },
            listSessionsForRequest(request) {
              return bindings.listSessionsForRequest(request);
            },
            registerAttentionProvider(provider) {
              bindings.registerAttentionProvider(id, provider);
            },
            listAttention(ctx) {
              return bindings.listAttention(ctx);
            },
            registerSessionTopologyProvider(provider) {
              bindings.registerSessionTopologyProvider(id, provider);
            },
            readSessionTopology() {
              return bindings.readSessionTopology();
            },
            registerSessionTargetResolver(resolver) {
              bindings.registerSessionTargetResolver(id, resolver);
            },
            resolveSessionTarget(sessionId) {
              return bindings.resolveSessionTarget(sessionId);
            },
            registerSessionHealthProvider(provider) {
              bindings.registerSessionHealthProvider(id, provider);
            },
            readSessionHealth(sessionId) {
              return bindings.readSessionHealth(sessionId);
            },
            registerSessionSuccessionAdapter(adapter) {
              bindings.registerSessionSuccessionAdapter(id, adapter);
            },
            listSuccessionCandidates() {
              return bindings.listSuccessionCandidates();
            },
            executeSessionSuccession(input) {
              return bindings.executeSessionSuccession(input);
            },
            registerSessionSuccessionVerifier(verifier) {
              bindings.registerSessionSuccessionVerifier(id, verifier);
            },
            verifySessionSuccession(input) {
              return bindings.verifySessionSuccession(input);
            },
            emitPluginEvent(event) {
              bindings.emitPluginEvent(id, event);
            },
            registerAgentTool(tool) {
              if (
                Object.hasOwn(agentToolInputs, tool.name) ||
                reservedMcpMetaToolNames.has(tool.name) ||
                tools.has(tool.name)
              )
                throw new Error('Duplicate or reserved tool: ' + tool.name);
              const validate = checkTool(tool);
              const {
                handler,
                name,
                title,
                description,
                access,
                exposure,
                inputSchema,
                annotations,
              } = tool;
              const descriptor = structuredClone({
                name,
                title,
                description,
                access,
                ...(exposure !== undefined && { exposure }),
                inputSchema,
                annotations,
              });
              tools.set(tool.name, { pluginId: id, handler, descriptor, validate });
              addedTools.push(tool.name);
              capabilities.mcpTools++;
            },
          });
          if (web) assets.set(id, { ...web });
          summaries.push({
            id,
            name,
            version,
            description,
            ...(scope && { scope }),
            capabilities,
            ...(web && {
              web: {
                entryUrl: base + 'entry.js',
                ...(web.cssFile && { cssUrl: base + 'style.css' }),
              },
            }),
          });
          active.push(plugin);
          const declaresGrouping = plugin.exclusiveCapabilities?.includes('session-grouping');
          if (declaresGrouping || isBuiltinGroupingPlugin(id)) {
            if (!declaresGrouping)
              api.log.warn({ pluginId: id }, 'pier.plugin.legacy_session_grouping');
            groupingPluginId = id;
          }
          closers.push({ id, unsubscribe: subscriptions.close, close: () => handle?.close?.() });
        } catch (error) {
          subscriptions.close();
          rollbackHost?.();
          for (const toolName of addedTools) {
            tools.delete(toolName);
          }
          if (registeredId && !hadUserEnabled) {
            userEnabledPlugins.delete(registeredId);
          }
          const message = error instanceof Error ? error.message : String(error);
          const target = candidateId ?? '<inline>';
          const hint = formatPluginRemediationHint(target);
          failuresList.push({
            ...(candidateId && { id: candidateId }),
            module: target,
            error: `Plugin server initialization failed: ${message}`,
            hint,
            stage: 'server',
          });
          api.log.warn(
            {
              pluginId: candidateId ?? null,
              module: target,
              stage: 'server',
              error: message,
              hint,
            },
            'pier.plugin.load_failed',
          );
        }
      }
      api.get('/plugins', async (req, reply) => {
        const principal = bindings.getRequestPrincipal(req);
        if (!principal) throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
        const scope: PluginAssetScope = principal.role === 'admin' ? 'admin' : 'user';
        const visible =
          scope === 'admin' ? summaries : summaries.filter((s) => userEnabledPlugins.has(s.id));
        // Browser module and stylesheet requests cannot supply Authorization.
        if (visible.some((s) => assets.has(s.id))) {
          const expiry = String(Date.now() + 120000);
          const cookiePath =
            resolveCookieBasePath(req, staticBasePath, trustForwardedPrefix) + assetRoot;
          const secureAttr = isSecureAssetRequest(req, trustForwardedPrefix) ? '; Secure' : '';
          reply.header(
            'Set-Cookie',
            `pier_assets=${scope}.${expiry}.${signAssetExpiry(token, scope, expiry)}; Path=${cookiePath}; Max-Age=120; HttpOnly; SameSite=Strict${secureAttr}`,
          );
        }
        return visible;
      });
      for (const [i, path] of assetRoutes.entries()) {
        api.get<{ Params: { id: string } }>(path, async (req, reply) => {
          const principal = bindings.getRequestPrincipal(req);
          if (!principal) throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
          if (principal.role !== 'admin' && !userEnabledPlugins.has(req.params.id)) {
            requireAdmin(req);
          }
          const asset = assets.get(req.params.id);
          const file = i === 0 ? asset?.entryFile : asset?.cssFile;
          if (!file) throw new PierError('not_found', 'Plugin asset not registered', 404);
          return sendCompressedPluginAsset(
            req,
            reply,
            file,
            i === 0 ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8',
          );
        });
      }
      api.get<{ Querystring: { access?: string } }>('/agent/tools', async (req) => {
        const principal = bindings.getRequestPrincipal(req);
        const caller = bindings.getTrustedCallerSession(req);
        if (
          !caller &&
          (!principal || (principal.role !== 'admin' && userEnabledPlugins.size === 0))
        )
          requireAdmin(req);
        const requestedAccess = mode(req.query.access);
        const access: PierMcpAccess = caller?.access === 'read' ? 'read' : requestedAccess;
        return [...tools.values()]
          .filter((t) =>
            caller
              ? t.pluginId === caller.restrictedPluginId
              : principal?.role === 'admin' || userEnabledPlugins.has(t.pluginId),
          )
          .map((t) => t.descriptor)
          .filter((t) => access === 'read-write' || t.access === 'read');
      });
      const bodyLimit = Math.ceil(replyImageLimits.totalBytes / 3) * 4 + 400_000;
      api.post('/agent-tools', { bodyLimit }, async (req) => {
        const body = req.body;
        const name = body && typeof body === 'object' && 'tool' in body ? body.tool : undefined;
        return calls.run(builtinIdentity(name), () => core(body, req));
      });
      api.post<{ Params: { toolName: string }; Querystring: { access?: string } }>(
        '/agent/tools/:toolName',
        { bodyLimit },
        async (req) => {
          const name = req.params.toolName;
          const plugin = tools.get(name);
          const caller = bindings.getTrustedCallerSession(req);
          const identity = plugin
            ? {
                toolName: name,
                access: plugin.descriptor.access,
                pluginId: plugin.pluginId,
                sessionId: caller?.sessionId,
              }
            : builtinIdentity(name);
          return calls.run(identity, async () => {
            const requestedAccess = mode(req.query.access);
            const access: PierMcpAccess = caller?.access === 'read' ? 'read' : requestedAccess;
            if (caller && plugin?.pluginId !== caller.restrictedPluginId)
              throw new PierError('forbidden', '该工具不属于当前会话。', 403);
            if (!identity) throw new PierError('not_found', 'Tool not registered', 404);
            if (access === 'read' && identity.access !== 'read')
              throw new PierError('forbidden', 'Write access required', 403);
            if (!plugin) return core({ tool: name, args: req.body }, req);
            if (
              !caller &&
              (!userEnabledPlugins.has(plugin.pluginId) || !bindings.getRequestPrincipal(req))
            )
              requireAdmin(req);
            if (!plugin.validate(req.body))
              throw new PierError('invalid_request', 'Invalid tool arguments', 400);
            try {
              return await plugin.handler(req.body as Record<string, unknown>, {
                access,
                async request({ method, url, payload }) {
                  if (!url.startsWith('/api/') || (access === 'read' && method !== 'GET'))
                    throw new PierError('forbidden', 'Invalid tool request', 403);
                  const forwarded = bindings.forwardInternalAuth(req);
                  // Only the daemon workspace credential may attest a standard MCP
                  // origin. Never promote a browser, service or plugin principal.
                  if (!caller && bindings.getRequestPrincipal(req)?.role === 'admin') {
                    const auth = Buffer.from(req.headers.authorization ?? '');
                    const master = Buffer.from('Bearer ' + token);
                    if (auth.length === master.length && timingSafeEqual(auth, master)) {
                      for (const key of ['x-pier-mcp-session-id', 'x-pier-mcp-request-id']) {
                        const value = req.headers[key];
                        if (typeof value === 'string' && value.length <= 200)
                          forwarded.headers[key] = value;
                      }
                    }
                  }
                  try {
                    const res = await api.inject({
                      method,
                      url,
                      payload,
                      headers: {
                        ...(!caller && { authorization: 'Bearer ' + token }),
                        ...forwarded.headers,
                      },
                    });
                    if (res.statusCode >= 400) {
                      const { error } = res.json();
                      throw new PierError(error.code, error.message, res.statusCode);
                    }
                    return res.json<object>();
                  } finally {
                    forwarded.cleanup?.();
                  }
                },
              });
            } catch (e) {
              if (e instanceof Error && e.name === 'ZodError')
                throw new PierError('invalid_request', 'Invalid tool arguments', 400);
              throw e;
            }
          });
        },
      );
    },
    loadedIds(): string[] {
      return summaries.map((s) => s.id);
    },
    sessionGroupingPluginId(): string | undefined {
      return groupingPluginId;
    },
    failures(): readonly PluginLoadFailure[] {
      return [...failuresList];
    },
    unsubscribe(pluginId: string) {
      if (groupingPluginId === pluginId) groupingPluginId = undefined;
      closers.find((entry) => entry.id === pluginId)?.unsubscribe();
    },
    async close(api: FastifyInstance) {
      for (const handle of closers) handle.unsubscribe();
      for (const handle of closers.splice(0).reverse()) {
        try {
          await handle.close();
        } catch {
          api.log.warn({ plugin: handle.id }, 'pier.plugin.close_failed');
        }
      }
    },
  };
}
