import { parseAgentToolCall } from '../agent-tools.ts';
import { remoteSession } from '../device-hub.ts';
import { peerSessionIdPattern, PierError } from '@ai-pier/core';
import type { PierPluginWebSocketConnection } from '@ai-pier/core/plugin';
import { formatPluginRemediationHint } from '../plugins.ts';
import type { ActivePluginWsEntry } from './plugin-stream-types.ts';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ServerContext } from '../server.ts';
export async function registerPluginRoutes(
  api: FastifyInstance,
  {
    hub,
    node,
    journal,
    app,
    routePluginFailures,
    localDeviceId,
    localNodeRuntime,
    executeAgentTool,
    registry,
    collectPluginFailures,
    principals,
    webSessionIds,
    requireAdmin,
    routeOwner,
    pluginRouteAuthenticators,
    pluginAuthenticated,
    extensionRouteRegistrations,
    extensionWebSocketRegistrations,
    pluginWsRoutes,
    activePluginWsConnections,
    activePluginWsSessionIds,
    wsConsumedTickets,
    extensionHost,
    requestAsRoutes,
    syncWorkspaceInfo,
    publishWorkspaceInfo,
    pluginBindings,
  }: ServerContext,
  isUpdatingForRestart?: () => boolean,
) {
  async function dispatchCore(body: unknown, req: FastifyRequest) {
    const call = parseAgentToolCall(body);
    const joined = await hub?.store.joined();
    // A runtime knows its local ID. Only this daemon knows whether the workspace
    // currently addresses it through a paired device. Explicit IDs are workspace IDs.
    const localId = req.headers['x-pier-local-session'];
    if (call.tool === 'session_send' && !call.args.fromSessionId && localId !== undefined) {
      if (typeof localId !== 'string' || !peerSessionIdPattern.test(localId))
        throw new PierError('invalid_request', '无效的本机会话 ID。', 400);
      call.args.fromSessionId = joined ? remoteSession(localDeviceId, localId) : localId;
    }
    if (joined) {
      if (!node) throw new PierError('hub_unreachable', '此采集节点未启动设备连接。', 503);
      return node.callAgentTool(call);
    }
    const principal = principals.get(req);
    return executeAgentTool(call, principal ? { principal } : undefined);
  }
  await syncWorkspaceInfo(false);
  await localNodeRuntime.init();
  await registry.register(api, extensionHost, pluginBindings, requireAdmin, dispatchCore);
  api.get('/plugins/diagnostics', async (req) => {
    requireAdmin(req);
    const failures = await collectPluginFailures();
    return {
      loaded: registry.loadedIds(),
      failures,
      skipped: localNodeRuntime.skipped(),
    };
  });
  for (const reg of extensionRouteRegistrations) {
    await api.register(async (extApi) => {
      extApi.addHook('onRoute', (options) => {
        options.config = { ...options.config, [routeOwner]: reg.pluginId };
      });
      if (reg.authenticateRequest || reg.allowRequestAs?.length) {
        const declaredRequestAs = new Set(
          (reg.allowRequestAs ?? []).map(
            (entry) =>
              `${entry.method.toUpperCase()}:/api${entry.path.startsWith('/') ? entry.path : '/' + entry.path}`,
          ),
        );
        extApi.addHook('onRoute', (routeOptions) => {
          const methods = Array.isArray(routeOptions.method)
            ? routeOptions.method
            : [routeOptions.method];
          for (const method of methods) {
            const upper = method.toUpperCase();
            const key = `${upper}:${routeOptions.url}`;
            if (reg.authenticateRequest) {
              if (pluginRouteAuthenticators.has(key)) {
                throw new Error('Duplicate plugin route authenticator: ' + key);
              }
              pluginRouteAuthenticators.set(key, {
                pluginId: reg.pluginId,
                authenticate: reg.authenticateRequest,
              });
            }
            if (declaredRequestAs.has(key)) {
              requestAsRoutes.allow(upper, routeOptions.url);
            }
          }
        });
      }
      extApi.addHook('onRequest', async (req) => {
        if (pluginAuthenticated.get(req) === reg.pluginId) return;
        if (!reg.allowUserPrincipals) {
          requireAdmin(req);
          return;
        }
        if (!principals.has(req)) {
          throw new PierError('forbidden', '无权访问此扩展接口。', 403);
        }
      });
      try {
        reg.register(extApi);
      } catch (error) {
        registry.unsubscribe(reg.pluginId);
        const message = error instanceof Error ? error.message : String(error);
        const hint = formatPluginRemediationHint(reg.pluginId);
        routePluginFailures.push({
          id: reg.pluginId,
          module: reg.pluginId,
          error: `Plugin route registration failed: ${message}`,
          hint,
          stage: 'server',
        });
        app.log.warn(
          {
            pluginId: reg.pluginId,
            module: reg.pluginId,
            stage: 'server',
            error: message,
            hint,
          },
          'pier.plugin.load_failed',
        );
      }
    });
  }
  publishWorkspaceInfo();
  for (const wsReg of extensionWebSocketRegistrations) {
    pluginWsRoutes.set(wsReg.fullUrl, wsReg);
    api.get(wsReg.path, { websocket: true }, (socket, req) => {
      if (isUpdatingForRestart?.()) {
        socket.close(1012, 'daemon_restarting_for_update');
        return;
      }
      const principal = principals.get(req);
      const ticket = wsConsumedTickets.get(req);
      if (!principal) {
        socket.close(4001, 'unauthorized');
        return;
      }
      let boundDeviceId = ticket?.deviceId;
      let closed = false;
      let closeInfo: { code?: number; reason?: string; revoked: boolean } | undefined;
      const abortController = new AbortController();
      const closeListeners = new Set<
        (info: { code?: number; reason?: string; revoked: boolean }) => void
      >();
      const finish = (info: { code?: number; reason?: string; revoked: boolean }) => {
        if (closed) return;
        closed = true;
        closeInfo = info;
        wsReg.activeConnections.delete(activeEntry);
        activePluginWsConnections.delete(activeEntry);
        abortController.abort();
        const listeners = [...closeListeners];
        closeListeners.clear();
        for (const listener of listeners) {
          try {
            listener(info);
          } catch {
            /* isolate close listener errors */
          }
        }
      };
      const closeSocket = (code = 1000, reason?: string, revoked = false) => {
        const validCode = code >= 1000 && code <= 4999 ? code : 1000;
        try {
          if (socket.readyState === socket.OPEN) {
            socket.close(validCode, reason?.slice(0, 120));
          } else if (socket.readyState === socket.CONNECTING) {
            socket.terminate();
          }
        } catch {
          try {
            socket.terminate();
          } catch {
            /* ignore */
          }
        }
        finish({ code: validCode, reason, revoked });
      };
      const activeEntry: ActivePluginWsEntry = {
        principal,
        getDeviceId: () => boundDeviceId,
        metadata: ticket?.metadata,
        revoke: (code, reason) => closeSocket(code, reason, true),
      };
      const wsWebSessionId = webSessionIds.get(req);
      if (wsWebSessionId) {
        activePluginWsSessionIds.set(activeEntry, wsWebSessionId);
      }
      wsReg.activeConnections.add(activeEntry);
      activePluginWsConnections.add(activeEntry);
      if (wsWebSessionId && journal.webSessions) {
        void journal.webSessions
          .isActive(wsWebSessionId)
          .then((active) => {
            if (!active) closeSocket(4001, 'session revoked', true);
          })
          .catch((error: unknown) => {
            req.log.debug?.(
              { error: error instanceof Error ? error.message : String(error) },
              'pier.plugin.ws_session_check_ignored',
            );
          });
      }
      socket.once('close', (code, reasonBuf) => {
        const reason = reasonBuf?.length ? reasonBuf.toString('utf8') : undefined;
        finish({ code, reason, revoked: false });
      });
      socket.on('error', () => {
        finish({ code: 1011, reason: 'socket error', revoked: false });
      });
      const conn: PierPluginWebSocketConnection = {
        socket,
        request: req,
        principal,
        ...(ticket && { ticket }),
        get deviceId() {
          return boundDeviceId;
        },
        signal: abortController.signal,
        close(code = 1000, reason?: string) {
          closeSocket(code, reason, false);
        },
        onClose(listener) {
          if (closed) {
            listener(closeInfo ?? { revoked: false });
            return () => {};
          }
          closeListeners.add(listener);
          return () => {
            closeListeners.delete(listener);
          };
        },
        bindDevice(deviceId: string) {
          boundDeviceId = deviceId;
          if (
            deviceId !== localDeviceId &&
            hub &&
            !hub.online(deviceId) &&
            !wsReg.allowOfflineDevice
          ) {
            closeSocket(4001, 'device offline', true);
          }
        },
      };
      try {
        const pending = wsReg.handler(conn);
        if (pending && typeof (pending as Promise<void>).catch === 'function') {
          void (pending as Promise<void>).catch((err) => {
            req.log.warn(
              {
                plugin: wsReg.pluginId,
                error: err instanceof Error ? err.message : String(err),
              },
              'pier.plugin.ws_handler_failed',
            );
            closeSocket(1011, 'handler error', false);
          });
        }
      } catch (err) {
        req.log.warn(
          {
            plugin: wsReg.pluginId,
            error: err instanceof Error ? err.message : String(err),
          },
          'pier.plugin.ws_handler_failed',
        );
        closeSocket(1011, 'handler error', false);
      }
    });
  }
}
