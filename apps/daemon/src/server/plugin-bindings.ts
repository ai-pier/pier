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
import { type PluginHostBindings } from '../plugin-server.ts';
import { normalizeSessionReference } from '../permission-defaults.ts';
import {
  clampReadCursorTimestamp,
  createSafeCursorMap,
  normalizeReadCursorPrincipal,
  normalizeReadCursorSessionId,
} from '../storage/read-cursors.ts';
import { readUnifiedQuotaOverview } from './quota-overview.ts';
import { createCapabilityProviderRegistry } from './capability-providers.ts';
import { createPluginDeviceBindings } from './plugin-device-bindings.ts';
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
  observer,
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
  peerMessageContributors,
  applyCreatePromptContributors,
  notifySessionCreated,
  attentionProviders,
  attentionFilters,
  sessionTopologyProviders,
  sessionProtectionProviders,
  registry,
  successionRegistry,
  archiveScopeForPrincipal,
}: HostContext) {
  const permissionDeps = createPermissionResolutionDeps({
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    app,
  });
  const capabilityProviders = createCapabilityProviderRegistry({
    sessionTopologyProviders,
    quotaOverviewProviders,
    hasLocalQuota: Boolean(quota),
    listEnabledExtensions: (principal) => registry.enabledExtensions(principal),
    isPluginVisibleToPrincipal: (pluginId, principal) =>
      registry.isPluginVisibleToPrincipal(pluginId, principal),
    getPrincipal: (request) =>
      request && typeof request === 'object' ? principals.get(request) : undefined,
    logWarn: (fields, message) => app.log.warn(fields, message),
  });
  const deviceBindings = createPluginDeviceBindings({
    service,
    hub,
    node,
    localDeviceId,
    localDeviceName,
    localNodeRuntime,
    shareGrants,
    principals,
    assertPluginCallScope,
    assertPluginDeviceAccess,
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
      const nowMs = Date.now();
      const readAt = options?.readAt
        ? clampReadCursorTimestamp(options.readAt, nowMs)
        : new Date(nowMs).toISOString();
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
        try {
          await notifySessionCreated({
            sessionId: receipt.sessionId,
            agent: input.agent,
            cwd: input.cwd,
            requestId: input.requestId,
            pierMcp: creationPayload.pierMcp,
            pluginData: input.pluginData,
          });
        } finally {
          observer.hintSession(receipt.sessionId);
        }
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
    ...deviceBindings,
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
    registerAttentionFilter(pluginId, filter) {
      attentionFilters.push({ pluginId, filter });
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
      const candidateFailedSessionIds = [
        ...new Set(
          coreItems
            .filter(
              (item): item is AttentionItem & { sessionId: string } =>
                item.reason === 'failed' && Boolean(item.sessionId),
            )
            .map((item) => item.sessionId),
        ),
      ];
      const suppressedFailureIds = new Set<string>();
      if (candidateFailedSessionIds.length > 0 && attentionFilters.length > 0) {
        const candidateFailedSet = new Set(candidateFailedSessionIds);
        for (const { pluginId, filter } of attentionFilters) {
          try {
            const result = await filter({
              ...(principal && { principal }),
              ...(ctx?.request !== undefined && { request: ctx.request }),
              sessionIds: candidateFailedSessionIds,
            });
            for (const sessionId of result?.suppressedFailureSessionIds ?? []) {
              if (candidateFailedSet.has(sessionId)) {
                suppressedFailureIds.add(sessionId);
              }
            }
          } catch (err) {
            app.log.warn(
              {
                plugin: pluginId,
                code: err instanceof PierError ? err.code : 'attention_filter_failed',
              },
              'pier.plugin.attention_filter_failed',
            );
          }
        }
      }
      const effectiveCoreItems = suppressedFailureIds.size
        ? coreItems.filter(
            (item) =>
              !(
                item.reason === 'failed' &&
                item.sessionId &&
                suppressedFailureIds.has(item.sessionId)
              ),
          )
        : coreItems;
      return sortAttentionItems([...effectiveCoreItems, ...pluginItems]);
    },
    registerSessionTopologyProvider(pluginId, provider) {
      return capabilityProviders.registerSessionTopologyProvider(pluginId, provider);
    },
    registerSessionProtectionProvider(pluginId, provider) {
      const entry = { pluginId, provider };
      sessionProtectionProviders.push(entry);
      return () => {
        const index = sessionProtectionProviders.indexOf(entry);
        if (index >= 0) sessionProtectionProviders.splice(index, 1);
      };
    },
    hasOtherSessionProtectionProviders(pluginId) {
      return sessionProtectionProviders.some((entry) => entry.pluginId !== pluginId);
    },
    async readSessionProtection(sessionId, options) {
      let preventGrouping = false;
      let preventAutomaticCapture = false;
      for (const entry of [...sessionProtectionProviders]) {
        if (options?.excludePluginId && entry.pluginId === options.excludePluginId) continue;
        try {
          const result = await entry.provider(sessionId);
          if (result?.preventGrouping) preventGrouping = true;
          if (result?.preventAutomaticCapture) preventAutomaticCapture = true;
          if (preventGrouping && preventAutomaticCapture) break;
        } catch (err) {
          app.log.warn(
            {
              pluginId: entry.pluginId,
              sessionId,
              error: err instanceof Error ? err.message : String(err),
            },
            'pier.plugin.session_protection_failed',
          );
          // Fail-closed when a protection provider errors so protected sessions are not accidentally captured or grouped.
          preventGrouping = true;
          preventAutomaticCapture = true;
          break;
        }
      }
      return { preventGrouping, preventAutomaticCapture };
    },
    async readSessionTopology(options) {
      return (await capabilityProviders.readSessionTopologyOverview(options)).items;
    },
    readSessionTopologyOverview(options) {
      return capabilityProviders.readSessionTopologyOverview(options);
    },
    readCapabilityAvailability(principal) {
      return capabilityProviders.readCapabilityAvailability(principal);
    },
    readCapabilityOverview(options) {
      return capabilityProviders.readCapabilityOverview(options);
    },
    registerScheduleOverviewProvider(pluginId, provider) {
      return capabilityProviders.registerScheduleOverviewProvider(pluginId, provider);
    },
    readScheduleOverview(options) {
      return capabilityProviders.readScheduleOverview(options);
    },
    registerChannelOverviewProvider(pluginId, provider) {
      return capabilityProviders.registerChannelOverviewProvider(pluginId, provider);
    },
    readChannelOverview(options) {
      return capabilityProviders.readChannelOverview(options);
    },
    registerUsageOverviewProvider(pluginId, provider) {
      return capabilityProviders.registerUsageOverviewProvider(pluginId, provider);
    },
    readUsageOverview(options) {
      return capabilityProviders.readUsageOverview(options);
    },
    registerExtensionSummaryProvider(pluginId, provider) {
      return capabilityProviders.registerExtensionSummaryProvider(pluginId, provider);
    },
    readExtensionSummaries(options) {
      return capabilityProviders.readExtensionSummaries(options);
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
      const peerCount = peerMessageContributors.length;
      return () => {
        creationHooks.length = hookCount;
        permissionDefaultResolvers.length = resolverCount;
        quotaOverviewProviders.length = quotaProviderCount;
        routingScopeAuthorizers.length = scopeAuthorizerCount;
        createPromptContributors.length = Math.min(createPromptContributors.length, createCount);
        sendPromptContributors.length = Math.min(sendPromptContributors.length, sendCount);
        peerMessageContributors.length = Math.min(peerMessageContributors.length, peerCount);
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
        for (let i = attentionFilters.length - 1; i >= 0; i--) {
          if (attentionFilters[i].pluginId === pluginId) {
            attentionFilters.splice(i, 1);
          }
        }
        for (let i = sessionProtectionProviders.length - 1; i >= 0; i--) {
          if (sessionProtectionProviders[i].pluginId === pluginId) {
            sessionProtectionProviders.splice(i, 1);
          }
        }
        capabilityProviders.unregisterPlugin(pluginId);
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
