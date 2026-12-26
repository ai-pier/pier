import { PierError } from '@ai-pier/core';
import type {
  CallDevicePluginOptions,
  ListDevicesOptions,
  OpenDeviceStreamOptions,
  PierDeviceStream,
  PierPluginDeviceInfo,
  PluginWorkspaceRole,
} from '@ai-pier/core/plugin';
import { FederatedService } from '../federated-service.ts';
import type { HubPrincipal } from '../hub-policy.ts';
import type { HostContext } from '../server.ts';

export function createPluginDeviceBindings({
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
}: Pick<
  HostContext,
  | 'service'
  | 'hub'
  | 'node'
  | 'localDeviceId'
  | 'localDeviceName'
  | 'localNodeRuntime'
  | 'shareGrants'
  | 'principals'
  | 'assertPluginCallScope'
  | 'assertPluginDeviceAccess'
>) {
  return {
    async listDevices(options?: ListDevicesOptions): Promise<PierPluginDeviceInfo[]> {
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
            quotaRequestTimeout: true,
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
    async callDevicePlugin<TResult = unknown>(
      callerPluginId: string,
      deviceId: string,
      pluginId: string,
      method: string,
      params?: unknown,
      options?: CallDevicePluginOptions,
    ): Promise<TResult> {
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
          return await new Promise<TResult>((resolve, reject) => {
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
              .then((value) => resolve(value as TResult), reject);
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
    async openDeviceStream(
      callerPluginId: string,
      deviceId: string,
      options: OpenDeviceStreamOptions,
    ): Promise<PierDeviceStream> {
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
  };
}
