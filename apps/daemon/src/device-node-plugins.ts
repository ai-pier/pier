import { PierError } from '@ai-pier/core';
import { pinnedAgent } from './device-tls.ts';
import {
  normalizeIdleTimeoutMs,
  normalizeMaxBufferedBytes,
  validateStreamParams,
  WebSocketDeviceStream,
} from './device-stream.ts';
import type { NodePluginRuntime } from './node-plugin-runtime.ts';
import {
  hubWsUrl,
  maxDeviceFrame,
  pluginCallSchema,
  pluginOpenStreamSchema,
} from './device-wire.ts';
import type { DeviceLinkTarget } from './device-node-wire-filter.ts';
import type { DeviceRequestHandler } from './device-node-requests.ts';
import type { DeviceNodeOptions } from './device-node.ts';
import type { UplinkPolicyGuard } from './uplink-policy.ts';

import WebSocket from 'ws';

export function registerDevicePluginHandlers(
  serve: DeviceRequestHandler,
  {
    getTarget,
    maxStreams,
    activeStreams,
    logFn,
    isReady,
    getPlugins,
    guard,
  }: {
    getTarget(): Promise<DeviceLinkTarget | undefined>;
    maxStreams: number;
    activeStreams: Set<WebSocketDeviceStream>;
    logFn?: DeviceNodeOptions['log'];
    isReady(): boolean;
    getPlugins(): Promise<NodePluginRuntime | undefined>;
    guard?: UplinkPolicyGuard;
  },
) {
  async function requirePlugins(pluginId: string) {
    guard?.assertPluginAllowed();
    const nodePlugins = await getPlugins();
    if (!nodePlugins) {
      throw new PierError(
        'plugin_unavailable_on_device',
        `目标设备未安装或未启用插件 ${pluginId}。`,
        501,
      );
    }
    return nodePlugins;
  }
  serve('plugin.call', pluginCallSchema, async (p) => {
    const nodePlugins = await requirePlugins(p.pluginId);
    return nodePlugins.callMethod({
      pluginId: p.pluginId,
      callerPluginId: p.callerPluginId,
      method: p.method,
      params: p.params,
    });
  });
  serve('plugin.openStream', pluginOpenStreamSchema, async (p) => {
    const nodePlugins = await requirePlugins(p.pluginId);
    const handler = nodePlugins.resolveStreamHandler(p.pluginId, p.callerPluginId, p.streamType);
    if (activeStreams.size >= maxStreams) {
      throw new PierError('device_stream_limit', '该设备并发数据流隧道数已达上限。', 429);
    }
    const target = await getTarget();
    if (!target || !isReady()) {
      throw new PierError('device_offline', '设备未连接到汇总中心。', 503);
    }
    const validatedParams = validateStreamParams(p.params);
    const maxBufferedBytes = normalizeMaxBufferedBytes(p.maxBufferedBytes);
    const idleTimeoutMs = normalizeIdleTimeoutMs(p.idleTimeoutMs);
    const url = hubWsUrl(target.origin, '/api/device-stream');
    const agent = target.pin ? pinnedAgent(target.pin) : undefined;
    const streamSocket = new WebSocket(url, {
      ...(agent && { agent }),
      headers: {
        Authorization: 'Bearer ' + target.token,
        'X-Pier-Device': target.deviceId,
        'X-Pier-Stream-Ticket': p.ticket,
      },
      maxPayload: maxDeviceFrame,
      handshakeTimeout: 10_000,
    });

    const abortController = new AbortController();
    let streamRef: WebSocketDeviceStream | undefined;
    const stream = await new Promise<WebSocketDeviceStream>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error, opened?: WebSocketDeviceStream) => {
        if (settled) return;
        settled = true;
        streamSocket.off('open', onOpen);
        streamSocket.off('unexpected-response', onUnexpected);
        streamSocket.off('error', onError);
        streamSocket.off('close', onClose);
        if (err || !opened) {
          agent?.destroy();
          try {
            streamSocket.terminate();
          } catch {
            /* ignore */
          }
          reject(err ?? new PierError('stream_connect_failed', '数据流连接失败。', 502));
        } else {
          resolve(opened);
        }
      };
      const onOpen = () => {
        // Attach WebSocketDeviceStream synchronously during 'open' so any WebSocket frames
        // coalesced with the HTTP 101 response (common behind reverse proxies) are buffered
        // instead of dropped before listeners bind on the next microtask.
        const opened = new WebSocketDeviceStream({
          streamId: p.streamId,
          deviceId: target.deviceId,
          pluginId: p.pluginId,
          streamType: p.streamType,
          socket: streamSocket,
          maxBufferedBytes,
          idleTimeoutMs,
          onCleanup: () => {
            if (streamRef) activeStreams.delete(streamRef);
            agent?.destroy();
            abortController.abort();
          },
        });
        streamRef = opened;
        finish(undefined, opened);
      };
      const onUnexpected = (_req: unknown, res: { statusCode?: number; resume(): void }) => {
        const status = res.statusCode ?? 502;
        res.resume();
        finish(
          new PierError(
            status === 401 || status === 403 ? 'invalid_stream_ticket' : 'stream_connect_failed',
            `汇总中心拒绝数据流连接（HTTP ${status}）。`,
            status >= 400 && status <= 599 ? status : 502,
          ),
        );
      };
      const onError = (err: Error) => {
        finish(new PierError('stream_connect_failed', err.message || '数据流连接失败。', 502));
      };
      const onClose = () => {
        finish(new PierError('stream_connect_failed', '数据流连接在建立前关闭。', 502));
      };
      streamSocket.once('open', onOpen);
      streamSocket.once('unexpected-response', onUnexpected);
      streamSocket.once('error', onError);
      streamSocket.once('close', onClose);
    });

    if (!isReady()) {
      stream.terminate(4001, 'device link closed');
      throw new PierError('device_offline', '设备控制链路已中断。', 503);
    }

    activeStreams.add(stream);
    try {
      const pending = handler(stream, {
        pluginId: p.pluginId,
        streamType: p.streamType,
        callerPluginId: p.callerPluginId,
        deviceId: target.deviceId,
        params: validatedParams,
        signal: abortController.signal,
      });
      if (pending && typeof (pending as Promise<void>).catch === 'function') {
        void (pending as Promise<void>).catch((err) => {
          logFn?.('warn', 'pier.device_node.stream_handler_failed', {
            plugin: p.pluginId,
            streamType: p.streamType,
            error: err instanceof Error ? err.message : String(err),
          });
          stream.close(1011, 'stream handler failed');
        });
      }
    } catch (err) {
      stream.close(1011, 'stream handler failed');
      throw err;
    }
    return { ok: true, streamId: p.streamId };
  });
}
