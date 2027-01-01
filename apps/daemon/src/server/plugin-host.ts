import type { FastifyRequest } from 'fastify';
import { PierError, type PierEvent, type ReplySettings } from '@ai-pier/core';
import type {
  DispatchProfileOverrideProvider,
  PluginAttentionFilter,
  PluginAttentionProvider,
  PluginSessionTopologyProvider,
  SessionProtectionProvider,
} from '@ai-pier/core/plugin';
import { BoundedEventDispatcher } from '../observation-budget/event-dispatcher.ts';
import { type PluginServerHost } from '../plugin-server.ts';
import { FederatedService } from '../federated-service.ts';
import type { RoutingContext } from '../server.ts';
import { createPluginRequests } from './plugin-requests.ts';
import { createPluginSubscriptions } from './plugin-subscriptions.ts';
import { buildSystemSendShuttingDownError } from './system-callback-send.ts';
import { LogicalDeliveryRerouteError, MAX_LOGICAL_DELIVERY_REROUTES } from './message-admission.ts';
import {
  createSessionSuccessionRegistry,
  prependSessionRedirectNotice,
} from '../session-target-redirect.ts';
import { annotateLogicalTargetReceipt } from '../session-groups/logical-target.ts';
import { ScopedShareRegistry } from '../scoped-share/registry.ts';
import {
  attachScopedShareProviderHost,
  createScopedShareProviderHost,
} from '../scoped-share/provider-host.ts';

export function createPluginHost(context: RoutingContext) {
  const {
    service,
    localDeviceId,
    storage,
    hub,
    journal,
    providerStore,
    quotaExhaustions,
    getDaemonOrigin,
    routingService,
    sessionQueue,
    sessionGroups,
    app,
    events,
    directory,
    applyRememberedPermissionMode,
    annotateSingleSession,
    withRememberedPermission,
    readRecordedOperation,
    sendSystemCallbackMessage,
    humanSendListeners,
    humanSendLifecycleListeners,
    operationReconciledListeners,
    sessionCreatedListeners,
    createPromptContributors,
    sendPromptContributors,
    peerMessageContributors,
    isDraining,
    shutdownPhases,
  } = context;
  const requests = createPluginRequests(context);
  const subscriptions = createPluginSubscriptions(context);
  const attentionProviders: Array<{ pluginId: string; provider: PluginAttentionProvider }> = [];
  const attentionFilters: Array<{ pluginId: string; filter: PluginAttentionFilter }> = [];
  const sessionTopologyProviders: Array<{
    pluginId: string;
    provider: PluginSessionTopologyProvider;
  }> = [];
  const sessionProtectionProviders: Array<{
    pluginId: string;
    provider: SessionProtectionProvider;
  }> = [];
  const dispatchProfileOverrideProviders: Array<{
    pluginId: string;
    provider: DispatchProfileOverrideProvider;
  }> = [];
  const successionRegistry = createSessionSuccessionRegistry((fields, message) => {
    app.log.warn(fields, message);
  });
  const scopedShareLog = (
    level: 'debug' | 'info' | 'warn' | 'error',
    fields: Record<string, unknown>,
    message: string,
  ) => {
    app.log[level](fields, message);
  };
  const scopedShareRegistry = new ScopedShareRegistry({ log: scopedShareLog });
  const scopedShareHost = createScopedShareProviderHost({
    registry: scopedShareRegistry,
    log: scopedShareLog,
  });
  const pluginEventListeners = new Set<(event: PierEvent, meta: { cwd: string }) => void>();
  const shutdownBeginListeners = new Set<() => void>();
  let shutdownBeginDispatched = false;
  const invokeShutdownBeginListener = (listener: () => void) => {
    try {
      listener();
    } catch (err) {
      app.log.warn(
        { code: err instanceof PierError ? err.code : 'plugin_shutdown_begin_failed' },
        'pier.plugin.shutdown_begin_failed',
      );
    }
  };
  const unregisterShutdownBeginHook = shutdownPhases.register(
    'begin',
    'notify-plugins-shutdown-begin',
    () => {
      if (shutdownBeginDispatched) return;
      shutdownBeginDispatched = true;
      for (const listener of [...shutdownBeginListeners]) {
        invokeShutdownBeginListener(listener);
      }
    },
    10,
  );
  const needsArchivedEnrichment = (row: { event: PierEvent }): boolean => {
    if (row.event.type !== 'session.updated' || !row.event.sessionId) return false;
    const payload = row.event.payload as { archived?: unknown } | undefined;
    return typeof payload?.archived !== 'boolean';
  };
  const deliverPluginRow = (row: { cwd: string; event: PierEvent }) => {
    for (const listener of [...pluginEventListeners]) {
      try {
        listener(row.event, { cwd: row.cwd });
      } catch (err) {
        app.log.warn(
          { code: err instanceof PierError ? err.code : 'plugin_event_failed' },
          'pier.plugin.event_failed',
        );
      }
    }
  };
  const eventDispatcher = new BoundedEventDispatcher({
    maxItemsPerSlice: 64,
    maxSliceMs: 4,
    prepareSlice: async (slice) => {
      if (!slice.some(needsArchivedEnrichment)) return slice;
      let archivedIds: Set<string> | undefined;
      try {
        archivedIds = await journal.archivedSessionIds('admin');
      } catch (err) {
        app.log.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'pier.plugin.event_archived_lookup_failed',
        );
        return slice;
      }
      return slice.map((row) => {
        if (!needsArchivedEnrichment(row)) return row;
        const existingPayload = row.event.payload as Record<string, unknown> | undefined;
        return {
          ...row,
          event: {
            ...row.event,
            payload: {
              ...existingPayload,
              archived: archivedIds.has(row.event.sessionId),
            },
          },
        };
      });
    },
    deliver: deliverPluginRow,
  });
  let syncTickEvents = 0;
  const unsubscribeHostEvents = events.subscribe((row) => {
    if (row.event.source === 'plugin' || pluginEventListeners.size === 0) return;
    if (!eventDispatcher.isBusy() && syncTickEvents < 16 && !needsArchivedEnrichment(row)) {
      if (syncTickEvents === 0) {
        queueMicrotask(() => {
          syncTickEvents = 0;
        });
      }
      syncTickEvents += 1;
      deliverPluginRow(row);
      return;
    }
    eventDispatcher.enqueue(row);
  });
  const extensionHost: PluginServerHost = {
    stateDir: journal.directory,
    ...requests.methods,
    ...subscriptions.methods,
    ...(storage?.pluginDatabase && { database: storage.pluginDatabase }),
    listLocalSessions() {
      return service.localList();
    },
    getMcpCaller(request) {
      const req = request as FastifyRequest;
      if (
        context.principals.get(req)?.role !== 'admin' ||
        !context.isInternalAgentToolRequest(req.headers)
      )
        return;
      const sessionId = req.headers['x-pier-mcp-session-id'];
      const requestId = req.headers['x-pier-mcp-request-id'];
      if (sessionId || requestId)
        return {
          ...(typeof sessionId === 'string' && { sessionId }),
          ...(typeof requestId === 'string' && { requestId }),
        };
    },
    listProviders() {
      return providerStore.list();
    },
    daemonOrigin() {
      return getDaemonOrigin();
    },
    listRuntimeRoots() {
      return service.runtimeRoots();
    },
    listRuntimeSources() {
      return service.runtimeSources();
    },
    listQuotaExhaustions() {
      return quotaExhaustions.listActive();
    },
    authorizeDirectory(cwd) {
      service.authorizeDirectory(cwd);
    },
    onPluginEvent(listener) {
      return events.subscribe(({ event }) => {
        if (event.source !== 'plugin') return;
        listener(event);
      });
    },
    onEvent(listener) {
      pluginEventListeners.add(listener);
      return () => {
        pluginEventListeners.delete(listener);
      };
    },
    onHumanSend(listener) {
      humanSendListeners.add(listener);
      return () => humanSendListeners.delete(listener);
    },
    onHumanSendLifecycle(listener) {
      humanSendLifecycleListeners.add(listener);
      return () => humanSendLifecycleListeners.delete(listener);
    },
    isShuttingDown() {
      return isDraining();
    },
    onShutdownBegin(listener) {
      if (shutdownBeginDispatched || isDraining()) {
        invokeShutdownBeginListener(listener);
        return () => {};
      }
      shutdownBeginListeners.add(listener);
      return () => {
        shutdownBeginListeners.delete(listener);
      };
    },
    onOperationReconciled(listener) {
      operationReconciledListeners.add(listener);
      return () => {
        operationReconciledListeners.delete(listener);
      };
    },
    async readOperation(requestId) {
      try {
        const op = await readRecordedOperation(requestId);
        return {
          requestId,
          sessionId: op.sessionId,
          ...(op.kind ? { kind: op.kind } : {}),
          state: op.state,
          ...(op.receipt && { receipt: op.receipt }),
          ...(op.error && { error: op.error }),
        };
      } catch (error) {
        if (error instanceof PierError && error.code === 'operation_not_found') return undefined;
        throw error;
      }
    },
    onSessionCreated(listener) {
      sessionCreatedListeners.add(listener);
      return () => sessionCreatedListeners.delete(listener);
    },
    registerCreatePromptContributor(contributor) {
      createPromptContributors.push(contributor);
    },
    registerPeerMessageContributor(contributor) {
      peerMessageContributors.push(contributor);
    },
    registerSendPromptContributor(contributor) {
      sendPromptContributors.push(contributor);
    },
    notifyWorkspaceChange() {
      void events.notifyDirectoryChange().catch((err) => {
        app.log.warn(
          { error: err instanceof Error ? err.message : String(err) },
          'pier.plugin.directory_notify_failed',
        );
      });
    },
    async listSessions() {
      return directory.read();
    },
    async readSession(sessionId, recentTurns = 1) {
      const resolved = await sessionGroups.resolveTarget(sessionId);
      const targetId = resolved.resolvedSessionId;
      const detail = await events.read(targetId, () =>
        service.read(targetId, { recentTurns, toolBodies: 'on-demand' }),
      );
      return withRememberedPermission(targetId, detail);
    },
    readToolBody(sessionId, ref) {
      return service.readToolBody(sessionId, ref);
    },
    async readSessionConfiguration(sessionId) {
      const { session, provider, replySelection, canConfigureReply } = await service.read(
        sessionId,
        { recentTurns: 1, toolBodies: 'on-demand' },
      );
      // Some runtimes expose the current selection only in the model catalog.
      let catalogSelection: ReplySettings | undefined;
      if (canConfigureReply && !replySelection?.model) {
        try {
          catalogSelection = (await service.replyModels(sessionId)).current;
        } catch (error) {
          if (
            !(error instanceof PierError) ||
            !['reply_settings_unavailable', 'read_only', 'session_read_only'].includes(error.code)
          ) {
            throw error;
          }
        }
      }
      const merged: ReplySettings | undefined =
        catalogSelection || replySelection ? { ...catalogSelection, ...replySelection } : undefined;
      const current = await applyRememberedPermissionMode(sessionId, merged);
      const annotatedSession = await annotateSingleSession(sessionId, session);
      return { session: annotatedSession, provider, replySelection: current };
    },
    creationCapabilities(agent, deviceId) {
      const isTargetRemote = Boolean(deviceId && deviceId !== localDeviceId);
      if (isTargetRemote) {
        return {
          pierMcp: Boolean(hub?.pierCreationSources(deviceId!).some((s) => s.agent === agent)),
        };
      }
      return service.creationCapabilities(agent);
    },
    permissionModes(agent, deviceId) {
      const isTargetRemote = Boolean(deviceId && deviceId !== localDeviceId);
      if (isTargetRemote) {
        if (!(service instanceof FederatedService)) {
          throw new PierError('device_not_found', '设备不存在。', 404);
        }
        return service.remotePermissionModes(deviceId!, agent);
      }
      return service.permissionModes(agent);
    },
    async sendSystemMessage(sessionId, text, requestId, options) {
      const barrier = shutdownPhases.barrier;
      if (isDraining() || !barrier.isAdmitting()) {
        throw buildSystemSendShuttingDownError(barrier.getRetryAfterSeconds());
      }
      for (let attempt = 0; attempt < MAX_LOGICAL_DELIVERY_REROUTES; attempt++) {
        const effective = await sessionGroups.resolveEffectiveTarget(sessionId, {
          allowExternalRedirect: !options?.skipTargetRedirect,
          resolveExternalRedirect: (sid) => successionRegistry.resolveSessionTarget(sid),
          skipGroupActiveCheck: options?.skipTargetRedirect === true,
        });
        const resolvedLogical = effective.resolvedLogical;
        const effectiveSessionId = effective.targetSessionId;
        const effectiveText = effective.redirected ? prependSessionRedirectNotice(text) : text;
        try {
          const receipt = await sendSystemCallbackMessage(
            effectiveSessionId,
            effectiveText,
            requestId,
            {
              ...options,
              sessionQueue,
              rawTarget: sessionId,
              knownGroupId: effective.groupId,
              logicalTarget: resolvedLogical.logicalTarget,
              skipGroupActiveCheck: options?.skipTargetRedirect === true,
              beforeSend: (effectiveSettings) =>
                routingService.assertSessionMessageAllowed(
                  undefined,
                  effectiveSessionId,
                  effectiveSettings,
                ),
            },
          );
          return annotateLogicalTargetReceipt(receipt, resolvedLogical, effectiveSessionId);
        } catch (error) {
          if (
            error instanceof LogicalDeliveryRerouteError &&
            attempt + 1 < MAX_LOGICAL_DELIVERY_REROUTES
          ) {
            continue;
          }
          throw error;
        }
      }
      throw new PierError(
        'session_group_conflict',
        '逻辑会话组在系统投递期间连续切换，请稍后重试。',
        409,
      );
    },
    sessionGroups: sessionGroups.asHostService(),
    log(level, msg, fields) {
      if (fields) app.log[level](fields, msg);
      else app.log[level](msg);
    },
  };
  attachScopedShareProviderHost(extensionHost, scopedShareHost);

  return {
    attentionProviders,
    attentionFilters,
    sessionTopologyProviders,
    sessionProtectionProviders,
    dispatchProfileOverrideProviders,
    successionRegistry,
    scopedShareRegistry,
    scopedShareHost,
    extensionHost,
    requestAsRoutes: requests.requestAsRoutes,
    syncWorkspaceInfo: subscriptions.syncWorkspaceInfo,
    publishWorkspaceInfo: subscriptions.publishWorkspaceInfo,
    closePluginSubscriptions: () => {
      unregisterShutdownBeginHook();
      shutdownBeginListeners.clear();
      unsubscribeHostEvents();
      eventDispatcher.close();
      pluginEventListeners.clear();
      subscriptions.closePluginSubscriptions();
    },
  };
}
