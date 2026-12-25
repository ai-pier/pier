import { hostname } from 'node:os';
import { type FastifyRequest } from 'fastify';
import { createNativeSession } from '../create-session.ts';
import {
  PierError,
  computeSessionAttention,
  isReadOnlyPermissionMode,
  sortAttentionItems,
  type AttentionItem,
  type PierMcpAccess,
} from '@ai-pier/core';
import type {
  PierPluginDeviceInfo,
  PluginWorkspaceRole,
  SessionTopologyInfo,
} from '@ai-pier/core/plugin';
import { type PluginHostBindings } from '../plugin-server.ts';
import { FederatedService } from '../federated-service.ts';
import { type HubPrincipal } from '../hub-policy.ts';
import { normalizeSessionReference } from '../permission-defaults.ts';
import {
  createSafeCursorMap,
  normalizeReadCursorPrincipal,
  normalizeReadCursorSessionId,
  normalizeReadCursorTimestamp,
} from '../storage/read-cursors.ts';
import { readUnifiedQuotaOverview } from './quota-overview.ts';
import { sanitizeSessionTopologyInfo } from './topology-sanitize.ts';
import { applyCreatePermissionChain, createPermissionResolutionDeps } from './permission-chain.ts';
import { createRemotePluginSession } from './remote-session-create.ts';
import type { ActivePluginWsEntry, ExtensionWebSocketRegistration } from './plugin-stream-types.ts';
import type { HostContext } from '../server.ts';
export function createPluginBindings({
  service,
  hub,
  node,
  journal,
  providerStore,
  app,
  events,
  directory,
  localDeviceId,
  localDeviceName,
  localNodeRuntime,
  agentToolAuth,
  shareGrants,
  principals,
  filterCatalogForPrincipal,
  authorizePrincipalSession,
  authorizePluginResource,
  isRemoteDevice,
  assertDeviceOwner,
  trustedCallers,
  sessionCredentialHeader,
  assertPluginCallScope,
  assertPluginDeviceAccess,
  extensionRouteRegistrations,
  extensionWebSocketRegistrations,
  forbiddenWsQueryTokenKeys,
  normalizePluginWsPath,
  issuePluginStreamTicket,
  consumePluginStreamTicket,
  creationHooks,
  permissionDefaultResolvers,
  quota,
  quotaOverviewProviders,
  publishBusMessage,
  routingScopeAuthorizers,
  routingService,
  workspacePermissionSettings,
  extensionHost,
  createPromptContributors,
  sendPromptContributors,
  applyCreatePromptContributors,
  notifySessionCreated,
  attentionProviders,
  sessionTopologyProviders,
  successionRegistry,
  archiveScopeForPrincipal,
}: HostContext) {
  const permissionDeps = createPermissionResolutionDeps({
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    app,
  });
  const pluginBindings: PluginHostBindings = {
    registerSessionCreationHook(pluginId, hook) {
      creationHooks.push({ pluginId, hook });
    },
    registerDefaultPermissionModeResolver(pluginId, resolve) {
      permissionDefaultResolvers.push({ pluginId, resolve });
    },
    registerQuotaOverviewProvider(pluginId, provider) {
      quotaOverviewProviders.push({ pluginId, provider });
    },
    registerProviderExtension(pluginId, contribution) {
      const unregister = providerStore.registerDynamicExtension(
        pluginId,
        contribution,
        (owner, error) => {
          app.log.warn(
            { pluginId: owner, error: error instanceof Error ? error.message : String(error) },
            'pier.plugin.provider_extension_close_failed',
          );
        },
      );
      extensionHost.notifyWorkspaceChange();
      let cleaned = false;
      return () => {
        if (cleaned) return;
        cleaned = true;
        unregister();
        extensionHost.notifyWorkspaceChange();
      };
    },
    notifyProvidersChanged(pluginId, providerId) {
      providerStore.notifyProvidersChanged(providerId, pluginId);
      extensionHost.notifyWorkspaceChange();
    },
    readQuotaOverview(options) {
      return readUnifiedQuotaOverview(
        {
          localDeviceId,
          quota,
          quotaOverviewProviders,
          getPrincipal: (request) =>
            request && typeof request === 'object' ? principals.get(request) : undefined,
          isShareGrant: (request) =>
            Boolean(request && typeof request === 'object' && shareGrants.has(request)),
          assertRemoteDeviceOwner: async (request, deviceId) => {
            if (isRemoteDevice(deviceId)) {
              await assertDeviceOwner(request as object, deviceId);
            }
          },
          logWarn: (fields, message) => app.log.warn(fields, message),
        },
        options,
      );
    },
    async readSessionReadCursors(options) {
      if (!journal.readCursors) return {};
      const principalId = normalizeReadCursorPrincipal(options?.principalId);
      return journal.readCursors.get(principalId, options?.sessionIds);
    },
    async markSessionsRead(sessionIds, options) {
      if (!journal.readCursors) return {};
      const principalId = normalizeReadCursorPrincipal(options?.principalId);
      const readAt = options?.readAt
        ? normalizeReadCursorTimestamp(options.readAt)
        : new Date().toISOString();
      const updates = createSafeCursorMap();
      for (const rawId of sessionIds) {
        const sessionId = normalizeReadCursorSessionId(rawId);
        updates[sessionId] = readAt;
      }
      const { cursors, changed } = await journal.readCursors.markRead(principalId, updates);
      if (Object.keys(changed).length > 0) {
        publishBusMessage({
          type: 'session.read_cursors.updated',
          principalId,
          cursors: changed,
        });
      }
      return cursors;
    },
    registerRoutingScopeAuthorizer(pluginId, authorizer) {
      routingScopeAuthorizers.push({ pluginId, authorizer });
    },
    resolveRoute(request, input) {
      return routingService.recommend(request, input);
    },
    assertDispatchRouteAllowed(request, input) {
      return routingService.assertDispatchRouteAllowed(request, input);
    },
    getTrustedCallerSession(request) {
      return trustedCallers.get(request as object);
    },
    readCreatedSessionId(pluginId, requestId) {
      return journal.sessionCredentials.readCreatedSessionId(pluginId, requestId);
    },
    async createSession(pluginId, input) {
      const localDeviceId = hub?.store.id ?? hostname();
      const isTargetRemote = Boolean(input.deviceId && input.deviceId !== localDeviceId);
      const trustedCaller = input.request ? trustedCallers.get(input.request as object) : undefined;
      const restricted = input.restrictedMcp || !!trustedCaller;
      if (restricted && isTargetRemote)
        throw new PierError('forbidden', '受限插件会话只能在本机创建。', 403);
      const callerSessionId =
        normalizeSessionReference(input.callerSessionId) ??
        normalizeSessionReference(trustedCaller?.sessionId);
      const supervisorSessionId = normalizeSessionReference(input.supervisorSessionId);
      const resolvedSettings = await applyCreatePermissionChain(permissionDeps, {
        agent: input.agent,
        cwd: input.cwd,
        deviceId: input.deviceId,
        requestId: input.requestId,
        settings: input.settings,
        ...(callerSessionId && { callerSessionId }),
        ...(supervisorSessionId && { supervisorSessionId }),
        ...(input.pluginData && { pluginData: input.pluginData }),
      });
      if (
        trustedCaller?.access === 'read' &&
        !isReadOnlyPermissionMode(resolvedSettings?.permissionMode)
      ) {
        throw new PierError('forbidden', '只读会话凭据不允许创建可写会话。', 403);
      }
      if (input.request) {
        const caller = principals.get(input.request as object);
        if (caller?.role === 'user') {
          if (!input.deviceId) {
            throw new PierError('device_access_denied', '无权在汇总中心本机新建会话。', 403);
          }
          const target = await hub?.store.get(input.deviceId);
          if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
          if (target.ownerId !== caller.id) {
            throw new PierError('device_access_denied', '无权在该设备新建会话。', 403);
          }
        }
      }
      await routingService.assertDispatchRouteAllowed(input.request, {
        ...(isTargetRemote && input.deviceId && { deviceId: input.deviceId }),
        agent: input.agent,
        cwd: input.cwd,
        provider: resolvedSettings?.provider,
        model: resolvedSettings?.model,
        effort: resolvedSettings?.effort,
      });
      const text = await applyCreatePromptContributors(
        input.text,
        input.pierMcp,
        input.pluginData,
        input.request,
      );
      const restrictedAccess: PierMcpAccess | undefined = restricted
        ? input.pierMcp === 'read' ||
          trustedCaller?.access === 'read' ||
          isReadOnlyPermissionMode(resolvedSettings?.permissionMode)
          ? 'read'
          : 'read-write'
        : input.pierMcp;
      const creationPayload = {
        agent: input.agent,
        cwd: input.cwd,
        text,
        requestId: input.requestId,
        ...(restrictedAccess && { pierMcp: restrictedAccess }),
        ...(restricted && { restrictedPluginId: pluginId }),
        ...(resolvedSettings && { settings: resolvedSettings }),
      };
      if (isTargetRemote) {
        return createRemotePluginSession(
          { service, journal, notifySessionCreated },
          {
            deviceId: input.deviceId!,
            agent: input.agent,
            cwd: input.cwd,
            text,
            requestId: input.requestId,
            ...(restrictedAccess && { pierMcp: restrictedAccess }),
            ...(restricted && { restrictedPluginId: pluginId }),
            ...(resolvedSettings && { settings: resolvedSettings }),
            ...(input.pluginData && { pluginData: input.pluginData }),
          },
        );
      }
      const receipt = await createNativeSession(
        service,
        journal,
        events,
        {
          ...creationPayload,
          ...(input.pluginData && { pluginData: input.pluginData }),
        },
        undefined,
        providerStore,
      );
      if (receipt.sessionId) {
        await notifySessionCreated({
          sessionId: receipt.sessionId,
          agent: input.agent,
          cwd: input.cwd,
          requestId: input.requestId,
          pierMcp: creationPayload.pierMcp,
          pluginData: input.pluginData,
        });
      }
      return receipt;
    },
    registerRoutes(pluginId, register, options) {
      extensionRouteRegistrations.push({
        pluginId,
        register,
        allowUserPrincipals: options?.allowUserPrincipals === true,
        authenticateRequest: options?.authenticateRequest,
        allowRequestAs: options?.allowRequestAs,
      });
    },
    registerWebSocket(pluginId, path, handler, options) {
      if (typeof handler !== 'function') {
        throw new Error(`Invalid WebSocket handler for plugin ${pluginId}`);
      }
      const { apiPath, fullUrl } = normalizePluginWsPath(pluginId, path);
      if (extensionWebSocketRegistrations.some((reg) => reg.fullUrl === fullUrl)) {
        throw new Error(`Duplicate plugin WebSocket route: ${fullUrl}`);
      }
      const ticketQueryParam = options?.ticketQueryParam?.trim() || 'ticket';
      if (forbiddenWsQueryTokenKeys.has(ticketQueryParam.toLowerCase())) {
        throw new Error(`Invalid ticketQueryParam name: ${ticketQueryParam}`);
      }
      const activeConnections = new Set<ActivePluginWsEntry>();
      const registration: ExtensionWebSocketRegistration = {
        pluginId,
        path: apiPath,
        fullUrl,
        handler,
        allowUserPrincipals: options?.allowUserPrincipals === true,
        requireTicket: options?.requireTicket !== false,
        ticketQueryParam,
        resourceAction: options?.resourceAction ?? 'read',
        allowOfflineDevice: options?.allowOfflineDevice === true,
        authorize: options?.authorize,
        activeConnections,
      };
      extensionWebSocketRegistrations.push(registration);
      return {
        revoke(filter, reason = 'connection revoked') {
          let closedCount = 0;
          for (const entry of [...activeConnections]) {
            const match =
              !filter ||
              filter({
                principal: entry.principal,
                deviceId: entry.getDeviceId(),
                metadata: entry.metadata,
              });
            if (match) {
              entry.revoke(4003, reason);
              closedCount++;
            }
          }
          return closedCount;
        },
        activeCount() {
          return activeConnections.size;
        },
      };
    },
    issueStreamTicket(pluginId, options) {
      return issuePluginStreamTicket(pluginId, options);
    },
    consumeStreamTicket(pluginId, ticket) {
      return consumePluginStreamTicket(pluginId, ticket);
    },
    async listDevices(options) {
      await localNodeRuntime.init();
      let principal: HubPrincipal | undefined;
      if (options?.request !== undefined) {
        if (shareGrants.has(options.request as object)) {
          throw new PierError('share_scope_denied', '外部分享凭证无权列举设备。', 403);
        }
        principal = principals.get(options.request as object);
        if (!principal) {
          throw new PierError('forbidden', '此操作仅限已认证用户执行。', 403);
        }
      }
      const ownerScope = principal?.role === 'user' ? principal.id : options?.ownerId;
      const result: PierPluginDeviceInfo[] = [];
      if (principal?.role !== 'user' && !options?.ownerId) {
        result.push({
          id: localDeviceId,
          name: localDeviceName,
          role: 'hub',
          local: true,
          online: true,
          platform: `${process.platform}/${process.arch}`,
          nodeVersion: process.version,
          plugins: localNodeRuntime.descriptors(),
          capabilities: {
            chunkedRpc: true,
            pluginCall: true,
            deviceStream: true,
            historyWindows: true,
            lazyToolBodies: true,
            creationControls: true,
            artifacts: true,
          },
        });
      }
      if (hub) {
        for (const d of await hub.store.list(ownerScope)) {
          result.push({
            id: d.id,
            name: d.name,
            role: 'node',
            local: false,
            online: hub.online(d.id),
            ...(d.maintenance && { maintenance: d.maintenance }),
            ...(d.ownerId && { ownerId: d.ownerId }),
            ...(d.platform && { platform: d.platform }),
            ...(d.nodeVersion && { nodeVersion: d.nodeVersion }),
            ...(d.lastSeen && { lastSeen: d.lastSeen }),
            plugins: hub.devicePlugins(d.id),
            capabilities: hub.deviceCapabilities(d.id),
          });
        }
      }
      return result;
    },
    async getWorkspaceRole(): Promise<PluginWorkspaceRole> {
      const joined = await hub?.store.joined();
      if (!joined) return { role: 'hub' };
      return {
        role: 'node',
        hubId: joined.id,
        hubOrigin: joined.origin,
        connection: node?.status() ?? 'disconnected',
      };
    },
    async callDevicePlugin(callerPluginId, deviceId, pluginId, method, params, options) {
      if (typeof deviceId !== 'string' || !deviceId.trim()) {
        throw new PierError('invalid_request', 'deviceId 不能为空。', 400);
      }
      assertPluginCallScope(callerPluginId, pluginId);
      await assertPluginDeviceAccess(callerPluginId, options?.request, deviceId);
      if (deviceId === localDeviceId) {
        const timeoutMs =
          options?.timeoutMs === undefined
            ? 30_000
            : Math.max(100, Math.min(300_000, Math.trunc(options.timeoutMs)));
        const controller = new AbortController();
        const onAbort = () => controller.abort();
        if (options?.signal) {
          if (options.signal.aborted) {
            throw new PierError('plugin_call_aborted', '插件调用已取消。', 499);
          }
          options.signal.addEventListener('abort', onAbort, { once: true });
        }
        let timer: NodeJS.Timeout | undefined;
        try {
          return await new Promise((resolve, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new PierError('plugin_call_timeout', '本机插件调用超时。', 504));
            }, timeoutMs);
            timer.unref();
            localNodeRuntime
              .callMethod({
                pluginId,
                callerPluginId,
                method,
                params,
                signal: controller.signal,
              })
              .then((value) => resolve(value as never), reject);
          });
        } finally {
          if (timer) clearTimeout(timer);
          options?.signal?.removeEventListener('abort', onAbort);
        }
      }
      if (!hub) {
        throw new PierError('device_not_found', '设备不存在。', 404);
      }
      if (service instanceof FederatedService) {
        return service.callRemoteDevicePlugin(deviceId, {
          pluginId,
          callerPluginId,
          method,
          params,
          timeoutMs: options?.timeoutMs,
          signal: options?.signal,
        });
      }
      return hub.callPlugin(deviceId, {
        pluginId,
        callerPluginId,
        method,
        params,
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      });
    },
    async openDeviceStream(callerPluginId, deviceId, options) {
      if (typeof deviceId !== 'string' || !deviceId.trim()) {
        throw new PierError('invalid_request', 'deviceId 不能为空。', 400);
      }
      const targetPluginId = options.pluginId ?? callerPluginId;
      assertPluginCallScope(callerPluginId, targetPluginId);
      await assertPluginDeviceAccess(callerPluginId, options.request, deviceId);
      if (deviceId === localDeviceId) {
        return localNodeRuntime.openLocalStream({
          pluginId: targetPluginId,
          callerPluginId,
          streamType: options.streamType,
          params: options.params,
          maxBufferedBytes: options.maxBufferedBytes,
          idleTimeoutMs: options.idleTimeoutMs,
        });
      }
      if (!hub) {
        throw new PierError('device_not_found', '设备不存在。', 404);
      }
      if (service instanceof FederatedService) {
        return service.openRemoteDeviceStream(deviceId, {
          pluginId: targetPluginId,
          callerPluginId,
          streamType: options.streamType,
          params: options.params,
          maxBufferedBytes: options.maxBufferedBytes,
          idleTimeoutMs: options.idleTimeoutMs,
          connectTimeoutMs: options.connectTimeoutMs,
          signal: options.signal,
        });
      }
      return hub.openDeviceStream(deviceId, {
        pluginId: targetPluginId,
        callerPluginId,
        streamType: options.streamType,
        params: options.params,
        maxBufferedBytes: options.maxBufferedBytes,
        idleTimeoutMs: options.idleTimeoutMs,
        connectTimeoutMs: options.connectTimeoutMs,
        signal: options.signal,
      });
    },
    getRequestPrincipal(request) {
      if (!request || typeof request !== 'object') return undefined;
      return principals.get(request);
    },
    authorizeResource(pluginId, request, action, resource) {
      return authorizePluginResource(pluginId, request, action, resource);
    },
    async authorizeSession(request, action, sessionId) {
      if (!request || typeof request !== 'object') return false;
      const principal = principals.get(request);
      if (!principal) return false;
      if (principal.role === 'admin') return true;
      try {
        await authorizePrincipalSession(principal, action, sessionId, request as FastifyRequest);
        return true;
      } catch {
        return false;
      }
    },
    async listSessionsForRequest(request) {
      if (!request || typeof request !== 'object') return { sessions: [], issues: [] };
      const principal = principals.get(request);
      if (!principal) return { sessions: [], issues: [] };
      const list = await directory.read();
      return filterCatalogForPrincipal(list, principal);
    },
    registerAttentionProvider(pluginId, provider) {
      attentionProviders.push({ pluginId, provider });
    },
    async listAttention(ctx) {
      const principal =
        ctx?.principal ??
        (ctx?.request && typeof ctx.request === 'object' ? principals.get(ctx.request) : undefined);
      const scope = principal?.id ?? 'admin';
      const [dismissals, archivedIds, rawCatalog] = await Promise.all([
        journal.attentionDismissals(scope),
        journal.archivedSessionIds(archiveScopeForPrincipal(principal)),
        directory.read(),
      ]);
      const visible = principal
        ? await filterCatalogForPrincipal(rawCatalog, principal, { archivedIds })
        : {
            ...rawCatalog,
            sessions: rawCatalog.sessions.map((session) =>
              archivedIds.has(session.id) ? { ...session, archived: true } : session,
            ),
          };
      const requestedIds = ctx?.sessionIds;
      const coreItems = computeSessionAttention(visible.sessions, {
        dismissals,
        ...(requestedIds !== undefined && { sessionIds: requestedIds }),
      });
      const requestedSet = requestedIds !== undefined ? new Set(requestedIds) : undefined;
      const pluginItems: AttentionItem[] = [];
      for (const { pluginId, provider } of attentionProviders) {
        try {
          const supplied = await provider({
            ...(principal && { principal }),
            ...(ctx?.request !== undefined && { request: ctx.request }),
            ...(requestedIds !== undefined && { sessionIds: requestedIds }),
          });
          for (const item of supplied ?? []) {
            if (requestedSet && (!item.sessionId || !requestedSet.has(item.sessionId))) continue;
            pluginItems.push({ ...item, source: item.source || pluginId });
          }
        } catch (err) {
          app.log.warn(
            {
              plugin: pluginId,
              code: err instanceof PierError ? err.code : 'attention_provider_failed',
            },
            'pier.plugin.attention_failed',
          );
        }
      }
      return sortAttentionItems([...coreItems, ...pluginItems]);
    },
    registerSessionTopologyProvider(pluginId, provider) {
      sessionTopologyProviders.push({ pluginId, provider });
    },
    readSessionTopology() {
      return (async () => {
        const merged = new Map<string, SessionTopologyInfo>();
        for (const { pluginId, provider } of sessionTopologyProviders) {
          try {
            const supplied = await provider();
            if (!supplied) continue;
            for (const [sessionId, info] of supplied.entries()) {
              const sanitized = sanitizeSessionTopologyInfo(info);
              const prev = merged.get(sessionId);
              merged.set(sessionId, prev ? { ...prev, ...sanitized } : sanitized);
            }
          } catch (err) {
            app.log.warn(
              {
                plugin: pluginId,
                code: err instanceof PierError ? err.code : 'session_topology_provider_failed',
              },
              'pier.plugin.session_topology_failed',
            );
          }
        }
        return merged;
      })();
    },
    registerSessionTargetResolver(pluginId, item) {
      successionRegistry.targetResolvers.push({ pluginId, item });
    },
    resolveSessionTarget(sessionId) {
      return successionRegistry.resolveSessionTarget(sessionId);
    },
    registerSessionHealthProvider(pluginId, item) {
      successionRegistry.healthProviders.push({ pluginId, item });
    },
    readSessionHealth(sessionId) {
      return successionRegistry.readSessionHealth(sessionId);
    },
    registerSessionSuccessionAdapter(pluginId, item) {
      successionRegistry.successionAdapters.push({ pluginId, item });
    },
    listSuccessionCandidates() {
      return successionRegistry.listSuccessionCandidates();
    },
    executeSessionSuccession(input) {
      return successionRegistry.executeSessionSuccession(input);
    },
    registerSessionSuccessionVerifier(pluginId, item) {
      successionRegistry.successionVerifiers.push({ pluginId, item });
    },
    verifySessionSuccession(input) {
      return successionRegistry.verifySessionSuccession(input);
    },
    emitPluginEvent(pluginId, event) {
      void events.publishPluginEvent(pluginId, event).catch((err) => {
        app.log.warn(
          { pluginId, error: err instanceof Error ? err.message : String(err) },
          'pier.plugin.event_publish_failed',
        );
      });
    },
    beginPluginRegistration(pluginId) {
      const hookCount = creationHooks.length;
      const resolverCount = permissionDefaultResolvers.length;
      const quotaProviderCount = quotaOverviewProviders.length;
      const scopeAuthorizerCount = routingScopeAuthorizers.length;
      const createCount = createPromptContributors.length;
      const sendCount = sendPromptContributors.length;
      return () => {
        creationHooks.length = hookCount;
        permissionDefaultResolvers.length = resolverCount;
        quotaOverviewProviders.length = quotaProviderCount;
        routingScopeAuthorizers.length = scopeAuthorizerCount;
        createPromptContributors.length = Math.min(createPromptContributors.length, createCount);
        sendPromptContributors.length = Math.min(sendPromptContributors.length, sendCount);
        for (let i = extensionRouteRegistrations.length - 1; i >= 0; i--) {
          if (extensionRouteRegistrations[i].pluginId === pluginId) {
            extensionRouteRegistrations.splice(i, 1);
          }
        }
        for (let i = extensionWebSocketRegistrations.length - 1; i >= 0; i--) {
          if (extensionWebSocketRegistrations[i].pluginId === pluginId) {
            extensionWebSocketRegistrations.splice(i, 1);
          }
        }
        for (let i = attentionProviders.length - 1; i >= 0; i--) {
          if (attentionProviders[i].pluginId === pluginId) {
            attentionProviders.splice(i, 1);
          }
        }
        for (let i = sessionTopologyProviders.length - 1; i >= 0; i--) {
          if (sessionTopologyProviders[i].pluginId === pluginId) {
            sessionTopologyProviders.splice(i, 1);
          }
        }
        successionRegistry.rollbackPlugin(pluginId);
      };
    },
    forwardInternalAuth(req) {
      if (!trustedCallers.has(req)) return agentToolAuth(principals.get(req));
      const auth = agentToolAuth();
      auth.headers[sessionCredentialHeader] = req.headers[sessionCredentialHeader] as string;
      return auth;
    },
  };

  return { pluginBindings };
}
