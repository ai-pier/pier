import { localNotice } from '../upgrade-state.ts';
import { hostname } from 'node:os';
import { z } from 'zod';
import { sessionImageRoutes } from '../session-images.ts';
import { eventRoutes } from '../event-stream.ts';
import { agentReadRoutes } from '../agent-routes.ts';
import { agentToolInputs } from '../agent-tools.ts';
import { createNativeSession } from '../create-session.ts';
import {
  PierError,
  isPermissionModeWithinCeiling,
  isReadOnlyPermissionMode,
  resolvePermissionModeForCeiling,
  sessionVisibilities,
  type PermissionMode,
} from '@ai-pier/core';
import type { PierService } from '@ai-pier/core/service';
import { resolveAndFormatMentions } from '../mentions.ts';
import { FederatedService } from '../federated-service.ts';
import { resolveSessionOwner } from '../hub-policy.ts';
import { normalizeSessionReference } from '../permission-defaults.ts';
import { maxPermissionModeSchema } from '../device-wire.ts';
import { applyCreatePermissionChain, createPermissionResolutionDeps } from './permission-chain.ts';
import { createRemoteSessionWithPendingSecurity } from './remote-session-create.ts';
import { params } from './schemas.ts';
import type { FastifyInstance } from 'fastify';
import type { ServerContext } from '../server.ts';

// User-facing creation contract: security ceiling/isolation are deliberately absent
// from the agent-facing workspace_session_create tool schema, but accepted on the HTTP edge.
const workspaceSessionCreateHttpSchema = agentToolInputs.workspace_session_create.extend({
  maxPermissionMode: maxPermissionModeSchema.optional(),
  visibility: z.enum(sessionVisibilities).optional(),
  ephemeral: z.boolean().optional(),
  delegatedOwnerId: z.string().min(1).max(256).optional(),
});
export function registerWorkspaceRoutes(
  api: FastifyInstance,
  {
    service,
    hub,
    journal,
    providerStore,
    events,
    eventBus,
    shutdown,
    directory,
    observer,
    sessionSearch,
    detailForRequest,
    shareGrants,
    principals,
    webSessionIds,
    trustedCallers,
    isDelegatedReadOnlyOwner,
    checkPrincipalSession,
    filterCatalogForPrincipal,
    authorizePrincipalSession,
    localCreation,
    applyCreatePromptContributors,
    notifySessionCreated,
    maintenanceListeners,
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    routingService,
    sessionGroups,
    app,
  }: ServerContext,
) {
  const permissionDeps = createPermissionResolutionDeps({
    extensionHost,
    permissionDefaultResolvers,
    workspacePermissionSettings,
    app,
  });
  eventRoutes(
    api,
    events,
    service,
    shutdown.signal,
    async (req) => {
      const grant = shareGrants.get(req);
      if (grant && !(await journal.resolveShareSession(grant.token))) return false;
      const webSessionId = webSessionIds.get(req);
      if (
        webSessionId &&
        journal.webSessions &&
        !(await journal.webSessions.isActive(webSessionId))
      )
        return false;
      return true;
    },
    async (req, sessionId) => {
      const shareGrant = shareGrants.get(req);
      if (shareGrant) return sessionId === shareGrant.sessionId;
      const principal = principals.get(req);
      if (!principal || principal.role === 'admin') return true;
      const querySession = (req.query as { session?: string } | undefined)?.session;
      if (typeof querySession === 'string') {
        return (
          sessionId === querySession && checkPrincipalSession(principal, 'read', sessionId, req)
        );
      }
      return (
        (await resolveSessionOwner(hub, sessionId)).ownerId === principal.id ||
        (await isDelegatedReadOnlyOwner(principal.id, sessionId))
      );
    },
    async (req, event) => {
      if (shareGrants.has(req)) return false;
      const principal = principals.get(req);
      if (!principal) return false;
      const querySession = (req.query as { session?: string } | undefined)?.session;
      if (typeof querySession === 'string' && event.sessionId !== querySession) return false;
      if (principal.role === 'admin') return true;
      if (event.ownerId) return event.ownerId === principal.id;
      if (event.sessionId)
        return (
          (await resolveSessionOwner(hub, event.sessionId)).ownerId === principal.id ||
          (await isDelegatedReadOnlyOwner(principal.id, event.sessionId))
        );
      return false;
    },
    eventBus,
    maintenanceListeners,
    () => localNotice(journal.directory),
    (req) => (shareGrants.has(req) ? undefined : (principals.get(req)?.id ?? 'admin')),
    {
      readWebSessionId: (req) => webSessionIds.get(req),
      canReceiveGroupEvent: async (req, sessionId) => {
        if (shareGrants.has(req)) return false;
        const principal = principals.get(req);
        if (!principal || principal.role === 'admin') return true;
        return checkPrincipalSession(principal, 'read', sessionId, req);
      },
    },
    async (principalId) =>
      typeof journal.attentionDismissalState === 'function'
        ? journal.attentionDismissalState(principalId)
        : { dismissals: await journal.attentionDismissals(principalId), revision: 0 },
  );
  sessionImageRoutes(api, service);
  api.get<{ Params: { id: string; key: string } }>(
    '/sessions/:id/visualizations/:key',
    {
      schema: {
        params: {
          type: 'object',
          required: ['id', 'key'],
          properties: {
            id: { type: 'string', maxLength: 200 },
            key: { type: 'string', pattern: '^[0-9a-f]{64}$' },
          },
        },
      },
    },
    async (req) => ({ html: await service.readHtml(req.params.id, req.params.key) }),
  );
  api.get<{ Params: { id: string }; Querystring: { path: string } }>(
    '/sessions/:id/artifact',
    {
      schema: {
        params,
        querystring: {
          type: 'object',
          additionalProperties: false,
          required: ['path'],
          properties: {
            path: { type: 'string', minLength: 1, maxLength: 4096 },
          },
        },
      },
    },
    async (req, reply) => {
      if (shareGrants.has(req)) {
        throw new PierError(
          'share_scope_denied',
          '外部单会话分享默认禁止预览宿主机 file:// 产物。',
          403,
        );
      }
      const artifact = await service.readArtifact(req.params.id, req.query.path);
      reply
        .type('application/json; charset=utf-8')
        .header('X-Content-Type-Options', 'nosniff')
        .header('Cache-Control', 'no-store');
      return artifact;
    },
  );
  const creationFields = (sources: ReturnType<PierService['pierCreationSources']>) => ({
    ...(sources.length > 0 && {
      creationAgents: sources.map(({ agent }) => agent),
      creationAgentLabels: Object.fromEntries(
        sources.flatMap(({ agent, label }) => (label ? [[agent, label]] : [])),
      ),
    }),
  });
  agentReadRoutes(
    api,
    service,
    events,
    directory,
    {
      id: hub?.store.id ?? hostname(),
      name: hub?.store.name ?? hostname(),
      role: 'center',
      online: true,
      ...creationFields(service.pierCreationSources()),
    },
    async () =>
      hub
        ? (await hub.store.list()).map((d) => ({
            id: d.id,
            name: d.name,
            role: 'node' as const,
            online: hub.online(d.id),
            ...(d.maintenance && { maintenance: d.maintenance }),
            ...creationFields(hub.pierCreationSources(d.id)),
          }))
        : [],
    async () => !!(await hub?.store.joined()),
    detailForRequest,
    (req) => {
      const principal = principals.get(req);
      if (!principal || principal.role === 'admin') {
        return {
          key: 'admin',
          includeCenter: true,
          devices: async () =>
            hub
              ? (await hub.store.list()).map((d) => ({
                  id: d.id,
                  name: d.name,
                  role: 'node' as const,
                  online: hub.online(d.id),
                  ...(d.maintenance && { maintenance: d.maintenance }),
                  ...creationFields(hub.pierCreationSources(d.id)),
                }))
              : [],
          filterCatalog: (list) => filterCatalogForPrincipal(list, principal),
        };
      }
      return {
        key: 'user:' + principal.id,
        includeCenter: false,
        devices: async () =>
          hub
            ? (await hub.store.list(principal.id)).map((d) => ({
                id: d.id,
                name: d.name,
                role: 'node' as const,
                online: hub.online(d.id),
                ...(d.maintenance && { maintenance: d.maintenance }),
                ...creationFields(hub.pierCreationSources(d.id)),
              }))
            : [],
        filterCatalog: (list) => filterCatalogForPrincipal(list, principal),
      };
    },
    sessionSearch,
    (req) => shareGrants.has(req),
  );
  api.post('/workspace/sessions', async (req) => {
    const parsed = workspaceSessionCreateHttpSchema.safeParse(req.body);
    if (!parsed.success) throw new PierError('invalid_request', '新会话请求无效。', 400);
    if (await hub?.store.joined())
      throw new PierError('workspace_requires_center', '请通过汇总中心新建会话。', 409);
    const {
      deviceId,
      mentions,
      pluginData,
      callerSessionId: bodyCallerSessionId,
      supervisorSessionId: bodySupervisorSessionId,
      sourceSessionId: bodySourceSessionId,
      lineageKind: bodyLineageKind,
      maxPermissionMode: rawMaxPermissionMode,
      visibility,
      ephemeral,
      delegatedOwnerId,
      ...creation
    } = parsed.data;
    const principal = principals.get(req);
    if (principal?.role === 'user') {
      const target = await hub?.store.get(deviceId);
      if (!target) throw new PierError('device_not_found', '设备不存在。', 404);
      if (target.ownerId !== principal.id)
        throw new PierError('device_access_denied', '无权在该设备新建会话。', 403);
    }
    const trustedCaller = trustedCallers.get(req as object);
    const sourceSessionId = normalizeSessionReference(bodySourceSessionId);
    const chainCallerSessionId =
      normalizeSessionReference(bodyCallerSessionId) ??
      normalizeSessionReference(trustedCaller?.sessionId) ??
      sourceSessionId;
    const chainSupervisorSessionId = normalizeSessionReference(bodySupervisorSessionId);
    if (principal?.role === 'user') {
      for (const refId of new Set(
        [chainCallerSessionId, chainSupervisorSessionId, sourceSessionId].filter(
          (id): id is string => Boolean(id),
        ),
      )) {
        await authorizePrincipalSession(principal, 'read', refId, req);
      }
    }
    const sourceLock = sourceSessionId
      ? await journal.sessionPermissionLock(sourceSessionId)
      : undefined;
    const resolvedSettings = await applyCreatePermissionChain(permissionDeps, {
      agent: creation.agent,
      cwd: creation.cwd,
      deviceId,
      requestId: creation.requestId,
      settings: creation.settings,
      ...(chainCallerSessionId && { callerSessionId: chainCallerSessionId }),
      ...(chainSupervisorSessionId && { supervisorSessionId: chainSupervisorSessionId }),
      ...(pluginData && { pluginData }),
    });
    const localDeviceId = hub?.store.id ?? hostname();
    const isTargetRemote = deviceId !== localDeviceId;
    const requestedMode = creation.settings?.permissionMode?.trim() || undefined;
    const rawRequestedMax = rawMaxPermissionMode?.trim() || undefined;
    if (
      sourceLock &&
      rawRequestedMax &&
      !isPermissionModeWithinCeiling(rawRequestedMax, sourceLock.maxPermissionMode)
    ) {
      throw new PierError(
        'permission_locked',
        '源会话已锁定权限上限，新建接续会话不得突破该上限。',
        403,
      );
    }
    const requestedMax = rawRequestedMax ?? sourceLock?.maxPermissionMode;
    if (
      requestedMax &&
      requestedMode &&
      !isPermissionModeWithinCeiling(requestedMode, requestedMax)
    ) {
      throw new PierError(
        'permission_locked',
        '所选权限模式超出该会话的 maxPermissionMode 上限。',
        403,
      );
    }
    let effectiveMaxMode = requestedMax;
    let effectiveSettings = resolvedSettings;
    if (requestedMax) {
      const availableModes: readonly PermissionMode[] =
        isTargetRemote && service instanceof FederatedService
          ? await service.remotePermissionModes(deviceId, creation.agent).catch(() => [])
          : await service.permissionModes(creation.agent).catch(() => []);
      const resolvedCeiling =
        resolvePermissionModeForCeiling(requestedMax, availableModes) ?? requestedMax;
      effectiveMaxMode = resolvedCeiling;
      const resolvedMode = resolvedSettings?.permissionMode ?? requestedMode;
      if (!resolvedMode) {
        effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
      } else if (!isPermissionModeWithinCeiling(resolvedMode, resolvedCeiling)) {
        effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
      } else if (
        requestedMode &&
        availableModes.length > 0 &&
        !availableModes.some((mode) => mode.id === requestedMode) &&
        isReadOnlyPermissionMode(requestedMode)
      ) {
        effectiveSettings = { ...resolvedSettings, permissionMode: resolvedCeiling };
      }
    }
    const trimmedDelegated = delegatedOwnerId?.trim() || undefined;
    const isLockedReadOnly = Boolean(
      effectiveMaxMode && isReadOnlyPermissionMode(effectiveMaxMode),
    );
    if (principal?.role === 'user' && trimmedDelegated !== undefined) {
      if (trimmedDelegated !== principal.id) {
        throw new PierError('forbidden', '普通用户禁止将 delegatedOwnerId 指定为其他用户。', 403);
      }
      if (!isLockedReadOnly) {
        throw new PierError(
          'forbidden',
          '普通用户仅可在只读会话场景下指定 delegatedOwnerId。',
          403,
        );
      }
    }
    const isolation =
      visibility !== undefined || ephemeral !== undefined || trimmedDelegated !== undefined
        ? {
            ...(visibility !== undefined && { visibility }),
            ...(ephemeral !== undefined && { ephemeral }),
            ...(trimmedDelegated && { delegatedOwnerId: trimmedDelegated }),
          }
        : undefined;
    if (!isTargetRemote && (effectiveSettings?.effort || effectiveSettings?.serviceTier)) {
      const createRuntime = service
        .runtimeSources()
        .find((rt) => rt.id === creation.agent && rt.canCreate);
      const effectiveProvider =
        effectiveSettings.provider ??
        providerStore.defaultForWireApis(createRuntime?.supportedWireApis, creation.agent);
      effectiveSettings = await providerStore.sanitizeProxySettings(
        effectiveProvider,
        effectiveSettings,
        undefined,
        { principal: principals.get(req) },
      );
    }
    const permissionMode = effectiveSettings?.permissionMode;
    await routingService.assertDispatchRouteAllowed(req, {
      ...(isTargetRemote && { deviceId }),
      agent: creation.agent,
      cwd: creation.cwd,
      provider: effectiveSettings?.provider,
      model: effectiveSettings?.model,
      effort: effectiveSettings?.effort,
    });
    const prepared =
      !isTargetRemote && !sourceSessionId && !chainSupervisorSessionId && !trimmedDelegated
        ? await localCreation(
            req,
            { ...creation, ...(effectiveSettings && { settings: effectiveSettings }) },
            pluginData,
          )
        : undefined;
    const pierMcp = prepared?.pierMcp ?? creation.pierMcp;
    const resolved = mentions?.length
      ? await resolveAndFormatMentions({
          text: prepared?.text ?? creation.text,
          mentions,
          receiverDeviceId: isTargetRemote ? deviceId : undefined,
          receiverHasMcp: !!pierMcp && !prepared?.restrictedPluginId,
          service,
          directory,
          authorizeMention:
            principal?.role === 'user'
              ? (targetId) => authorizePrincipalSession(principal, 'mention', targetId, req)
              : undefined,
          resolveMentionTarget: (id) => sessionGroups.resolveTarget(id),
        })
      : undefined;
    const finalText = await applyCreatePromptContributors(
      resolved?.text ?? prepared?.text ?? creation.text,
      prepared?.restrictedPluginId ? undefined : pierMcp,
      pluginData,
      req,
    );
    const effectiveLineageKind =
      bodyLineageKind ?? (sourceSessionId ? 'switch-runtime' : undefined);
    const lineageSessionCreated = sourceSessionId
      ? {
          agent: creation.agent,
          cwd: creation.cwd,
          ...(isTargetRemote && { deviceId }),
          requestId: creation.requestId,
          ...(creation.pierMcp && { pierMcp: creation.pierMcp }),
          ...(pluginData && { pluginData }),
          sourceSessionId,
          ...(effectiveLineageKind && { lineageKind: effectiveLineageKind }),
        }
      : undefined;
    const effectiveCreation = {
      ...creation,
      ...(sourceSessionId && { sourceSessionId }),
      ...(effectiveLineageKind && { lineageKind: effectiveLineageKind }),
      ...(effectiveSettings && { settings: effectiveSettings }),
      ...(effectiveMaxMode && { maxPermissionMode: effectiveMaxMode }),
      ...(isolation && { isolation }),
      ...prepared,
      text: finalText,
    };
    const remoteResult = isTargetRemote
      ? await createRemoteSessionWithPendingSecurity(
          { service, journal },
          {
            deviceId,
            creation: effectiveCreation,
            pendingSecurity: {
              ...(permissionMode && { permissionMode, persistPermission: true }),
              ...(effectiveMaxMode && { maxPermissionMode: effectiveMaxMode }),
              ...(isolation && { isolation }),
              ...(lineageSessionCreated && { sessionCreated: lineageSessionCreated }),
            },
          },
        )
      : undefined;
    const receipt = remoteResult
      ? remoteResult.receipt
      : await (async () => {
          if (await hub?.store.operationRoute(effectiveCreation.requestId))
            throw new PierError('request_conflict', '这个请求标识已用于远程操作。', 409);
          return createNativeSession(
            service,
            journal,
            events,
            {
              ...effectiveCreation,
              ...(pluginData && { pluginData }),
              ...(principals.get(req) && { principal: principals.get(req) }),
            },
            undefined,
            providerStore,
          );
        })();
    if (receipt.sessionId) {
      if (isTargetRemote && !remoteResult?.consumedPending) {
        if (effectiveMaxMode)
          await journal.lockSessionPermissionMode(receipt.sessionId, effectiveMaxMode);
        if (permissionMode)
          await journal.rememberSessionPermissionMode(receipt.sessionId, permissionMode);
        if (isolation) await journal.setSessionIsolation(receipt.sessionId, isolation);
      }
      try {
        await notifySessionCreated({
          sessionId: receipt.sessionId,
          agent: effectiveCreation.agent,
          cwd: effectiveCreation.cwd,
          ...(isTargetRemote && { deviceId }),
          requestId: effectiveCreation.requestId,
          pierMcp: effectiveCreation.pierMcp,
          pluginData,
          ...(sourceSessionId && { sourceSessionId }),
          ...(effectiveLineageKind && { lineageKind: effectiveLineageKind }),
        });
      } finally {
        if (!isTargetRemote) observer.hintSession(receipt.sessionId);
      }
    }
    return receipt;
  });
}
