import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import {
  pluginProtocolVersion,
  type PierDeviceStream,
  type PierPlugin,
  type PierPluginDeviceInfo,
  type PluginResourceAction,
  type PluginResourceDescriptor,
} from '@ai-pier/core/plugin';
import { registerCli } from './cli.ts';
import type { PreviewEngineOptions } from './engine.ts';
import {
  previewLimits,
  type CreatePreviewSessionInput,
  type PreviewDeviceSummary,
  type PreviewFrameResponse,
  type PreviewInteractInput,
  type PreviewPickedElement,
  type PreviewProxyHttpInput,
  type PreviewProxyHttpResponse,
  type PreviewSessionSummary,
  type PreviewSnapshotResponse,
  type PreviewTargetsResponse,
} from './model.ts';
import {
  registerPreviewNode,
  type PreviewFrameStreamMeta,
  type PreviewNodeOptions,
} from './node.ts';
import { collectSelfPorts } from './security.ts';
import { previewTools } from './tools.ts';

export * from './model.ts';
export * from './security.ts';
export * from './targets.ts';
export * from './engine.ts';
export * from './node.ts';
export * from './client.ts';
export * from './tools.ts';

export interface PreviewPluginOptions extends PreviewEngineOptions, PreviewNodeOptions {}

interface WsSocketLike {
  readyState: number;
  bufferedAmount?: number;
  send(data: string | Buffer): void;
  close(code?: number, reason?: string): void;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
}

interface TrackedSession {
  id: string;
  deviceId: string;
  deviceName: string;
  local: boolean;
  ownerId?: string;
  summary: PreviewSessionSummary;
  activeStreams: Set<PierDeviceStream>;
  activeSseClosers: Set<() => void>;
}

interface ActiveRemoteLease {
  leaseId: string;
  stream: PierDeviceStream;
}

const sessionIdParamSchema = {
  type: 'object',
  required: ['id'],
  properties: {
    id: { type: 'string', minLength: 1, maxLength: 128 },
  },
};

function readNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item));
}

function supportsPreviewOnDevice(device: PierPluginDeviceInfo): {
  previewSupported: boolean;
  streamsSupported: boolean;
} {
  const hasPlugin = device.plugins.some((p) => p.id === 'preview');
  const pluginCallOk = device.local || device.capabilities.pluginCall === true;
  const deviceStreamOk = device.local || device.capabilities.deviceStream === true;
  const previewPluginDesc = device.plugins.find((p) => p.id === 'preview');
  const hasFrameStream = device.local || Boolean(previewPluginDesc?.streams?.includes('frames'));
  return {
    previewSupported: Boolean(hasPlugin && pluginCallOk),
    streamsSupported: Boolean(hasPlugin && deviceStreamOk && hasFrameStream),
  };
}

function assembleStreamFrame(
  meta: PreviewFrameStreamMeta,
  payload: Buffer,
  local: boolean,
): { frame: PreviewFrameResponse; buffer?: Buffer } {
  const base: PreviewFrameResponse = {
    sessionId: meta.sessionId,
    deviceId: meta.deviceId,
    deviceName: meta.deviceName,
    local,
    mode: meta.mode,
    url: meta.url,
    title: meta.title,
    viewport: meta.viewport,
    width: meta.width,
    height: meta.height,
    canGoBack: meta.canGoBack,
    canGoForward: meta.canGoForward,
    consoleErrorCount: meta.consoleErrorCount,
    consoleErrors: meta.consoleErrors,
    blockedRequests: meta.blockedRequests,
    revision: meta.revision,
    capturedAt: meta.capturedAt,
    ...(meta.fallbackReason ? { fallbackReason: meta.fallbackReason } : {}),
  };

  if (meta.mode === 'headless' && meta.encoding === 'binary' && payload.byteLength > 0) {
    const mimeType = meta.mimeType === 'image/png' ? 'image/png' : 'image/jpeg';
    return {
      buffer: payload,
      frame: {
        ...base,
        mimeType,
        imageDataUrl: `data:${mimeType};base64,${payload.toString('base64')}`,
      },
    };
  }
  if (meta.mode === 'sandbox' && meta.sandboxMeta) {
    return {
      frame: {
        ...base,
        sandbox: {
          html: payload.toString('utf8'),
          status: meta.sandboxMeta.status,
          contentType: meta.sandboxMeta.contentType,
          truncated: meta.sandboxMeta.truncated,
          ...(meta.sandboxMeta.reason ? { reason: meta.sandboxMeta.reason } : {}),
        },
      },
    };
  }
  return { frame: base };
}

function attachFrameStreamDecoder(
  deviceStream: PierDeviceStream,
  local: boolean,
  callbacks: {
    onFrame: (frame: PreviewFrameResponse, buffer?: Buffer) => void;
    onSessionClosed: (reason?: string) => void;
    onError: (err: { code?: string; status?: number; message: string }) => void;
  },
): () => void {
  let pendingMeta: PreviewFrameStreamMeta | null = null;
  let pendingChunks: Buffer[] = [];
  let pendingBytes = 0;

  const offControl = deviceStream.onControl((msg) => {
    if (msg.type === 'frame-start' && msg.payload) {
      const meta = msg.payload as unknown as PreviewFrameStreamMeta;
      if (!meta.chunkCount || meta.byteLength === 0) {
        pendingMeta = null;
        pendingChunks = [];
        pendingBytes = 0;
        const { frame, buffer } = assembleStreamFrame(meta, Buffer.alloc(0), local);
        callbacks.onFrame(frame, buffer);
        return;
      }
      pendingMeta = meta;
      pendingChunks = [];
      pendingBytes = 0;
      return;
    }
    if (msg.type === 'session-closed') {
      callbacks.onSessionClosed(
        typeof msg.payload?.reason === 'string' ? msg.payload.reason : 'session_closed',
      );
      return;
    }
    if (msg.type === 'error') {
      callbacks.onError({
        code: typeof msg.payload?.code === 'string' ? msg.payload.code : 'preview_stream_error',
        status: typeof msg.payload?.status === 'number' ? msg.payload.status : 500,
        message:
          typeof msg.payload?.message === 'string' ? msg.payload.message : '预览数据流发生错误。',
      });
    }
  });

  const offData = deviceStream.onData((data) => {
    if (!pendingMeta) return;
    const buf =
      typeof data === 'string'
        ? Buffer.from(data, 'utf8')
        : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    pendingChunks.push(buf);
    pendingBytes += buf.byteLength;
    if (pendingChunks.length >= pendingMeta.chunkCount || pendingBytes >= pendingMeta.byteLength) {
      const combined = Buffer.concat(pendingChunks, pendingBytes);
      const meta = pendingMeta;
      pendingMeta = null;
      pendingChunks = [];
      pendingBytes = 0;
      const { frame, buffer } = assembleStreamFrame(meta, combined, local);
      callbacks.onFrame(frame, buffer);
    }
  });

  return () => {
    offControl();
    offData();
    pendingMeta = null;
    pendingChunks = [];
    pendingBytes = 0;
  };
}

export function createPreviewPlugin(options: PreviewPluginOptions = {}): PierPlugin {
  return {
    protocolVersion: pluginProtocolVersion,
    id: 'preview',
    name: 'Local & Cross-Device Browser Preview',
    description:
      'Safely preview loopback dev servers on local or paired remote devices inside PierSidePane via headless Chromium viewport, binary frame streams, controlled loopback HTTP proxy, and composer context attachment.',
    version: manifest.version,
    cli: registerCli,
    skill: () => readFileSync(new URL('../SKILL.md', import.meta.url), 'utf8'),
    web: {
      entryFile: fileURLToPath(new URL('entry.js', webRoot)),
      cssFile: fileURLToPath(new URL('style.css', webRoot)),
    },
    node(host) {
      return registerPreviewNode(host, options);
    },
    server(host) {
      for (const tool of previewTools) host.registerAgentTool(tool);

      const optionBlockedPorts = [
        ...(options.blockedPorts ?? []),
        ...readNumberList(host.options.blockedPorts),
      ];

      const sessionRegistry = new Map<string, TrackedSession>();
      const deviceCreateQueues = new Map<string, Promise<void>>();
      const remoteLeases = new Map<string, ActiveRemoteLease>();
      const pendingLeases = new Map<string, Promise<string>>();

      async function withDeviceCreateLock<T>(deviceId: string, task: () => Promise<T>): Promise<T> {
        const prev = deviceCreateQueues.get(deviceId) ?? Promise.resolve();
        let release!: () => void;
        const next = new Promise<void>((resolve) => {
          release = resolve;
        });
        deviceCreateQueues.set(deviceId, next);
        await prev;
        try {
          return await task();
        } finally {
          if (deviceCreateQueues.get(deviceId) === next) {
            deviceCreateQueues.delete(deviceId);
          }
          release();
        }
      }

      let cachedLocalDevice: PierPluginDeviceInfo | null = null;

      async function getLocalDevice(): Promise<PierPluginDeviceInfo> {
        if (cachedLocalDevice) return cachedLocalDevice;
        const devices = await host.listDevices();
        const local = devices.find((d) => d.local);
        if (!local) {
          throw new PierError('device_not_found', '未找到本地设备信息。', 500);
        }
        cachedLocalDevice = local;
        return local;
      }

      async function assertAuthorized(
        req: FastifyRequest,
        action: PluginResourceAction,
        resource: PluginResourceDescriptor,
      ): Promise<void> {
        const principal = host.getRequestPrincipal(req);
        if (!principal) {
          throw new PierError('preview_access_denied', '预览能力仅限已认证用户访问。', 403);
        }
        const ok = await host.authorizeResource(req, action, resource);
        if (!ok) {
          throw new PierError('preview_access_denied', '无权访问或操作预览资源。', 403);
        }
      }

      function extraBlockedPortsFor(
        api: FastifyInstance,
        req: FastifyRequest,
        isLocal: boolean,
      ): number[] {
        if (!isLocal) {
          return [...optionBlockedPorts];
        }
        const ports = collectSelfPorts({
          serverAddress: api.server?.address?.(),
          socketLocalPort: req.socket?.localPort,
          hostHeader: typeof req.headers.host === 'string' ? req.headers.host : undefined,
          envPort: process.env.PIER_PORT,
          extraBlockedPorts: optionBlockedPorts,
        });
        return [...ports];
      }

      function countActiveSessionsForDevice(deviceId: string): number {
        let count = 0;
        for (const entry of sessionRegistry.values()) {
          if (entry.deviceId === deviceId) count += 1;
        }
        return count;
      }

      function buildDeviceSummaries(
        devices: readonly PierPluginDeviceInfo[],
      ): PreviewDeviceSummary[] {
        return devices.map((device) => {
          const support = supportsPreviewOnDevice(device);
          return {
            id: device.id,
            name: device.name,
            role: device.role,
            local: device.local,
            online: device.online,
            ...(device.platform ? { platform: device.platform } : {}),
            previewSupported: support.previewSupported,
            streamsSupported: support.streamsSupported,
            activeSessions: countActiveSessionsForDevice(device.id),
          };
        });
      }

      /**
       * Resolve and authorize the target device for a request.
       * - Omitted `deviceId` defaults to the local Hub device (preserving backward compatibility
       *   with `preview-targets:local` authorization).
       * - Explicit remote `deviceId` validates visibility, ownership/ACL, online status, and
       *   plugin capability before invoking the device.
       */
      async function resolveTargetDevice(
        req: FastifyRequest,
        action: PluginResourceAction,
        requestedDeviceId?: string,
      ): Promise<PierPluginDeviceInfo> {
        const local = await getLocalDevice();
        const trimmed = requestedDeviceId?.trim();
        const targetId = trimmed || local.id;

        if (targetId === local.id) {
          await assertAuthorized(req, action, { type: 'preview-targets', id: 'local' });
          return local;
        }

        const visibleDevices = await host.listDevices({ request: req });
        const found = visibleDevices.find((d) => d.id === targetId);
        if (!found) {
          // Determine whether device is unauthorized vs unknown (fail closed for non-admin callers).
          const principal = host.getRequestPrincipal(req);
          if (!principal || principal.role !== 'admin') {
            throw new PierError('preview_access_denied', '无权访问目标设备的预览能力。', 403);
          }
          throw new PierError('device_not_found', `未找到设备：${targetId}`, 404);
        }

        await assertAuthorized(req, action, {
          type: 'preview-targets',
          id: found.id,
          ...(found.ownerId !== undefined && { ownerId: found.ownerId }),
        });

        if (!found.online) {
          throw new PierError('device_offline', `目标设备「${found.name}」当前离线。`, 503);
        }
        const support = supportsPreviewOnDevice(found);
        if (!support.previewSupported) {
          throw new PierError(
            'plugin_unavailable_on_device',
            `目标设备「${found.name}」未安装或未启用 @ai-pier/plugin-preview 插件。`,
            501,
          );
        }
        return found;
      }

      function evictSessionLocalState(sessionId: string): TrackedSession | undefined {
        const entry = sessionRegistry.get(sessionId);
        if (!entry) return undefined;
        sessionRegistry.delete(sessionId);
        for (const stream of [...entry.activeStreams]) {
          try {
            stream.close(1000, 'session closed');
          } catch {
            /* ignore */
          }
        }
        entry.activeStreams.clear();
        for (const closeSse of [...entry.activeSseClosers]) {
          try {
            closeSse();
          } catch {
            /* ignore */
          }
        }
        entry.activeSseClosers.clear();
        wsHandle.revoke((info) => info.metadata?.sessionId === sessionId, 'preview_session_closed');
        return entry;
      }

      function evictAllSessionsForDevice(deviceId: string, reason: string): void {
        const affected: string[] = [];
        for (const entry of sessionRegistry.values()) {
          if (entry.deviceId === deviceId) affected.push(entry.id);
        }
        for (const sid of affected) {
          evictSessionLocalState(sid);
        }
        wsHandle.revoke((info) => info.deviceId === deviceId, reason);
      }

      function releaseRemoteLeaseIfIdle(deviceId: string): void {
        if (countActiveSessionsForDevice(deviceId) > 0) return;
        const lease = remoteLeases.get(deviceId);
        if (!lease) return;
        remoteLeases.delete(deviceId);
        try {
          if (!lease.stream.closed) {
            lease.stream.sendControl({ type: 'close-all' });
            lease.stream.close(1000, 'no active preview sessions');
          }
        } catch {
          /* ignore */
        }
      }

      async function ensureRemoteLease(
        device: PierPluginDeviceInfo,
        req: FastifyRequest,
      ): Promise<string | undefined> {
        if (device.local) return undefined;
        const existing = remoteLeases.get(device.id);
        if (existing && !existing.stream.closed) {
          return existing.leaseId;
        }
        const inFlight = pendingLeases.get(device.id);
        if (inFlight) return inFlight;

        const opening = (async () => {
          const leaseId = randomUUID();
          const stream = await host.openDeviceStream(device.id, {
            pluginId: 'preview',
            streamType: 'lease',
            params: { leaseId },
            idleTimeoutMs: 0,
            request: req,
          });

          const readyPromise = new Promise<void>((resolveReady, rejectReady) => {
            let settled = false;
            const timer = setTimeout(() => {
              if (settled) return;
              settled = true;
              offCtrl();
              offClose();
              resolveReady();
            }, 2_000);
            timer.unref();
            const offCtrl = stream.onControl((msg) => {
              if (msg.type === 'lease-ready' && !settled) {
                settled = true;
                clearTimeout(timer);
                offCtrl();
                offClose();
                resolveReady();
              }
            });
            const offClose = stream.onClose((info) => {
              if (!settled) {
                settled = true;
                clearTimeout(timer);
                offCtrl();
                offClose();
                rejectReady(
                  new PierError('device_offline', info.reason || '远端预览租约连接已断开。', 503),
                );
              }
            });
          });

          const record: ActiveRemoteLease = { leaseId, stream };
          remoteLeases.set(device.id, record);
          stream.onClose(() => {
            if (remoteLeases.get(device.id)?.leaseId === leaseId) {
              remoteLeases.delete(device.id);
            }
            evictAllSessionsForDevice(device.id, 'device_disconnected');
          });

          await readyPromise;
          return leaseId;
        })();

        pendingLeases.set(device.id, opening);
        try {
          return await opening;
        } finally {
          pendingLeases.delete(device.id);
        }
      }

      async function requireAuthorizedSession(
        req: FastifyRequest,
        sessionId: string,
        action: PluginResourceAction,
      ): Promise<TrackedSession> {
        const entry = sessionRegistry.get(sessionId);
        if (!entry) {
          throw new PierError('preview_session_not_found', `未找到预览会话：${sessionId}`, 404);
        }
        await assertAuthorized(req, action, {
          type: 'preview-session',
          id: entry.id,
          ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
        });
        return entry;
      }

      // Register WebSocket endpoint for low-latency live preview frame streaming bridged
      // directly onto `openDeviceStream('frames')` with Origin + one-time ticket + disconnect teardown!
      const wsHandle = host.registerWebSocket(
        'ws',
        async (conn) => {
          const sock = conn.socket as WsSocketLike;
          const sessionId =
            typeof conn.ticket?.metadata?.sessionId === 'string'
              ? conn.ticket.metadata.sessionId
              : '';
          const entry = sessionRegistry.get(sessionId);
          if (!entry) {
            try {
              sock.send(
                JSON.stringify({
                  type: 'closed',
                  code: 'preview_session_not_found',
                  reason: 'session_not_found',
                }),
              );
            } catch {
              /* ignore */
            }
            conn.close(4004, 'preview session not found');
            return;
          }

          let deviceStream: PierDeviceStream;
          try {
            deviceStream = await host.openDeviceStream(entry.deviceId, {
              pluginId: 'preview',
              streamType: 'frames',
              params: {
                sessionId: entry.id,
                intervalMs: 900,
                imageType: 'jpeg',
              },
              signal: conn.signal,
            });
          } catch (err) {
            const code = err instanceof PierError ? err.code : 'preview_stream_failed';
            const message = err instanceof Error ? err.message : String(err);
            try {
              sock.send(JSON.stringify({ type: 'error', code, message }));
            } catch {
              /* ignore */
            }
            conn.close(1011, code);
            return;
          }

          entry.activeStreams.add(deviceStream);
          let browserPaused = false;
          let backpressureTimer: ReturnType<typeof setInterval> | null = null;

          const detachDecoder = attachFrameStreamDecoder(deviceStream, entry.local, {
            onFrame(frame) {
              entry.summary = {
                ...entry.summary,
                url: frame.url,
                title: frame.title,
                viewport: frame.viewport,
                width: frame.width,
                height: frame.height,
                canGoBack: frame.canGoBack,
                canGoForward: frame.canGoForward,
                consoleErrorCount: frame.consoleErrorCount,
                consoleErrors: frame.consoleErrors,
                blockedRequests: frame.blockedRequests,
                revision: frame.revision,
                updatedAt: frame.capturedAt,
              };
              if (sock.readyState !== 1) return;
              // Apply browser-side backpressure onto the remote device stream.
              const buffered = sock.bufferedAmount ?? 0;
              if (buffered > 512 * 1024) {
                if (!browserPaused) {
                  browserPaused = true;
                  deviceStream.pause();
                  if (!backpressureTimer) {
                    backpressureTimer = setInterval(() => {
                      if (sock.readyState !== 1) {
                        if (backpressureTimer) clearInterval(backpressureTimer);
                        backpressureTimer = null;
                        return;
                      }
                      if ((sock.bufferedAmount ?? 0) < 128 * 1024) {
                        browserPaused = false;
                        if (backpressureTimer) clearInterval(backpressureTimer);
                        backpressureTimer = null;
                        if (!deviceStream.closed) deviceStream.resume();
                      }
                    }, 60);
                    backpressureTimer.unref();
                  }
                }
                return;
              }
              try {
                sock.send(JSON.stringify({ type: 'frame', frame }));
              } catch {
                /* socket closing */
              }
            },
            onSessionClosed(reason) {
              try {
                if (sock.readyState === 1) {
                  sock.send(JSON.stringify({ type: 'closed', reason: reason ?? 'session_closed' }));
                }
              } catch {
                /* ignore */
              }
              conn.close(1000, reason ?? 'session_closed');
            },
            onError(err) {
              try {
                if (sock.readyState === 1) {
                  sock.send(JSON.stringify({ type: 'error', ...err }));
                }
              } catch {
                /* ignore */
              }
            },
          });

          const cleanup = () => {
            if (backpressureTimer) {
              clearInterval(backpressureTimer);
              backpressureTimer = null;
            }
            detachDecoder();
            entry.activeStreams.delete(deviceStream);
            if (!deviceStream.closed) {
              deviceStream.close(1000, 'browser ws closed');
            }
          };

          conn.onClose(cleanup);
          deviceStream.onClose((info) => {
            if (backpressureTimer) {
              clearInterval(backpressureTimer);
              backpressureTimer = null;
            }
            detachDecoder();
            entry.activeStreams.delete(deviceStream);
            try {
              if (sock.readyState === 1) {
                sock.send(
                  JSON.stringify({
                    type: 'closed',
                    reason: info.reason || 'device_stream_closed',
                  }),
                );
              }
            } catch {
              /* ignore */
            }
            conn.close(1000, info.reason || 'device_stream_closed');
          });

          sock.on('message', (raw: unknown) => {
            if (deviceStream.closed) return;
            try {
              const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
              const parsed = JSON.parse(text) as {
                type?: unknown;
                intervalMs?: unknown;
                imageType?: unknown;
              };
              if (parsed.type === 'capture') {
                deviceStream.sendControl({
                  type: 'capture',
                  ...(parsed.imageType === 'png' || parsed.imageType === 'jpeg'
                    ? { payload: { imageType: parsed.imageType } }
                    : {}),
                });
              } else if (parsed.type === 'pause') {
                deviceStream.sendControl({ type: 'pause' });
              } else if (parsed.type === 'resume') {
                deviceStream.sendControl({ type: 'resume' });
              } else if (parsed.type === 'set-interval' && typeof parsed.intervalMs === 'number') {
                deviceStream.sendControl({
                  type: 'set-interval',
                  payload: { intervalMs: parsed.intervalMs },
                });
              }
            } catch {
              /* ignore malformed client control frame */
            }
          });
        },
        { allowUserPrincipals: true, requireTicket: true },
      );

      host.registerRoutes(
        (rawApi) => {
          const api = rawApi as FastifyInstance;

          api.get('/plugins/preview/devices', async (req, reply) => {
            const principal = host.getRequestPrincipal(req);
            if (!principal) {
              throw new PierError('preview_access_denied', '预览能力仅限已认证用户访问。', 403);
            }
            const visible = await host.listDevices({ request: req });
            if (principal.role !== 'admin' && visible.length === 0) {
              // Fail closed if user has neither owned devices nor local permission
              await assertAuthorized(req, 'read', { type: 'preview-targets', id: 'local' });
            }
            const local = await getLocalDevice();
            reply.header('Cache-Control', 'no-store');
            reply.header('X-Content-Type-Options', 'nosniff');
            return {
              localDeviceId: local.id,
              devices: buildDeviceSummaries(visible),
            };
          });

          api.get<{ Querystring: { deviceId?: string } }>(
            '/plugins/preview/targets',
            {
              schema: {
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                  },
                },
              },
            },
            async (req, reply) => {
              const targetDevice = await resolveTargetDevice(req, 'read', req.query?.deviceId);
              const extraBlockedPorts = extraBlockedPortsFor(api, req, targetDevice.local);
              const remoteTargets = await host.callDevicePlugin<PreviewTargetsResponse>(
                targetDevice.id,
                'preview',
                'targets',
                { extraBlockedPorts },
                { request: req },
              );

              const visibleSessions: PreviewSessionSummary[] = [];
              for (const entry of sessionRegistry.values()) {
                if (req.query?.deviceId && entry.deviceId !== targetDevice.id) continue;
                const canRead = await host.authorizeResource(req, 'read', {
                  type: 'preview-session',
                  id: entry.id,
                  ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
                });
                if (canRead) visibleSessions.push(entry.summary);
              }

              const visibleDevices = await host.listDevices({ request: req });
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return {
                ...remoteTargets,
                deviceId: targetDevice.id,
                deviceName: targetDevice.name,
                local: targetDevice.local,
                sessions: visibleSessions,
                devices: buildDeviceSummaries(visibleDevices),
              };
            },
          );

          api.post<{ Body: PreviewProxyHttpInput }>(
            '/plugins/preview/proxy',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                    url: { type: 'string', maxLength: 2048 },
                    host: { type: 'string', maxLength: 256 },
                    port: { type: 'number' },
                    path: { type: 'string', maxLength: 1024 },
                    method: {
                      type: 'string',
                      enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
                    },
                    headers: {
                      type: 'object',
                      additionalProperties: { type: 'string', maxLength: 2048 },
                    },
                    bodyBase64: { type: 'string', maxLength: 1_500_000 },
                    maxBytes: { type: 'integer', minimum: 1, maximum: 2 * 1024 * 1024 },
                    overflowMode: { type: 'string', enum: ['error', 'truncate'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const body = req.body ?? {};
              const targetDevice = await resolveTargetDevice(req, 'read', body.deviceId);
              const extraBlockedPorts = extraBlockedPortsFor(api, req, targetDevice.local);
              const result = await host.callDevicePlugin<PreviewProxyHttpResponse>(
                targetDevice.id,
                'preview',
                'proxy.http',
                {
                  ...body,
                  extraBlockedPorts,
                },
                { request: req },
              );
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return {
                ...result,
                deviceId: targetDevice.id,
                deviceName: targetDevice.name,
              };
            },
          );

          api.get<{ Querystring: { deviceId?: string } }>(
            '/plugins/preview/sessions',
            {
              schema: {
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                  },
                },
              },
            },
            async (req, reply) => {
              if (req.query?.deviceId) {
                await resolveTargetDevice(req, 'read', req.query.deviceId);
              } else {
                await assertAuthorized(req, 'read', { type: 'preview-targets', id: 'local' });
              }
              const visible: PreviewSessionSummary[] = [];
              for (const entry of sessionRegistry.values()) {
                if (req.query?.deviceId && entry.deviceId !== req.query.deviceId) continue;
                const ok = await host.authorizeResource(req, 'read', {
                  type: 'preview-session',
                  id: entry.id,
                  ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
                });
                if (ok) visible.push(entry.summary);
              }
              reply.header('Cache-Control', 'no-store');
              return { sessions: visible };
            },
          );

          api.post<{ Body: CreatePreviewSessionInput }>(
            '/plugins/preview/sessions',
            {
              schema: {
                body: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    deviceId: { type: 'string', minLength: 1, maxLength: 128 },
                    url: { type: 'string', maxLength: 2048 },
                    host: { type: 'string', maxLength: 256 },
                    port: { type: 'number' },
                    path: { type: 'string', maxLength: 1024 },
                    viewport: { type: 'string', enum: ['desktop', 'mobile'] },
                    mode: { type: 'string', enum: ['auto', 'headless', 'sandbox'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const body = req.body ?? {};
              const targetDevice = await resolveTargetDevice(req, 'write', body.deviceId);
              const principal = host.getRequestPrincipal(req);
              const extraBlockedPorts = extraBlockedPortsFor(api, req, targetDevice.local);
              const summary = await withDeviceCreateLock(targetDevice.id, async () => {
                const leaseId = await ensureRemoteLease(targetDevice, req);
                const created = await host.callDevicePlugin<
                  PreviewSessionSummary & { evictedSessionIds?: string[]; maxSessions?: number }
                >(
                  targetDevice.id,
                  'preview',
                  'session.create',
                  {
                    input: body,
                    ownerId: principal?.id,
                    ...(leaseId ? { leaseId } : {}),
                    extraBlockedPorts,
                  },
                  { request: req },
                );

                const {
                  evictedSessionIds,
                  maxSessions: _deviceMaxSessions,
                  ...createdSummary
                } = created;
                if (Array.isArray(evictedSessionIds)) {
                  for (const evictedId of evictedSessionIds) {
                    if (typeof evictedId === 'string' && evictedId !== createdSummary.id) {
                      evictSessionLocalState(evictedId);
                    }
                  }
                }

                const nextSummary: PreviewSessionSummary = {
                  ...createdSummary,
                  deviceId: targetDevice.id,
                  deviceName: targetDevice.name,
                  local: targetDevice.local,
                };
                sessionRegistry.set(nextSummary.id, {
                  id: nextSummary.id,
                  deviceId: targetDevice.id,
                  deviceName: targetDevice.name,
                  local: targetDevice.local,
                  ownerId: principal?.id,
                  summary: nextSummary,
                  activeStreams: new Set(),
                  activeSseClosers: new Set(),
                });
                return nextSummary;
              });

              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return summary;
            },
          );

          api.get<{ Params: { id: string } }>(
            '/plugins/preview/sessions/:id',
            { schema: { params: sessionIdParamSchema } },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              try {
                const fresh = await host.callDevicePlugin<{ summary: PreviewSessionSummary }>(
                  entry.deviceId,
                  'preview',
                  'session.get',
                  { sessionId: entry.id },
                  { request: req },
                );
                entry.summary = {
                  ...fresh.summary,
                  deviceId: entry.deviceId,
                  deviceName: entry.deviceName,
                  local: entry.local,
                };
              } catch (err) {
                if (err instanceof PierError && err.status === 404) {
                  evictSessionLocalState(entry.id);
                  releaseRemoteLeaseIfIdle(entry.deviceId);
                }
                throw err;
              }
              reply.header('Cache-Control', 'no-store');
              return entry.summary;
            },
          );

          api.get<{
            Params: { id: string };
            Querystring: { format?: 'json' | 'png' | 'jpeg'; imageType?: 'jpeg' | 'png' };
          }>(
            '/plugins/preview/sessions/:id/frame',
            {
              schema: {
                params: sessionIdParamSchema,
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    format: { type: 'string', enum: ['json', 'png', 'jpeg'] },
                    imageType: { type: 'string', enum: ['jpeg', 'png'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              const wantsBinary = req.query.format === 'png' || req.query.format === 'jpeg';
              const imageType = wantsBinary
                ? (req.query.format as 'png' | 'jpeg')
                : req.query.imageType === 'png'
                  ? 'png'
                  : 'jpeg';
              let frame: PreviewFrameResponse;
              try {
                frame = await host.callDevicePlugin<PreviewFrameResponse>(
                  entry.deviceId,
                  'preview',
                  'session.frame',
                  { sessionId: entry.id, imageType },
                  { request: req },
                );
              } catch (err) {
                if (err instanceof PierError && err.status === 404) {
                  evictSessionLocalState(entry.id);
                  releaseRemoteLeaseIfIdle(entry.deviceId);
                }
                throw err;
              }
              const enriched: PreviewFrameResponse = {
                ...frame,
                deviceId: entry.deviceId,
                deviceName: entry.deviceName,
                local: entry.local,
              };
              entry.summary = {
                ...entry.summary,
                url: enriched.url,
                title: enriched.title,
                viewport: enriched.viewport,
                width: enriched.width,
                height: enriched.height,
                canGoBack: enriched.canGoBack,
                canGoForward: enriched.canGoForward,
                consoleErrorCount: enriched.consoleErrorCount,
                consoleErrors: enriched.consoleErrors,
                blockedRequests: enriched.blockedRequests,
                revision: enriched.revision,
                updatedAt: enriched.capturedAt,
              };
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              if (wantsBinary && enriched.imageDataUrl && enriched.mimeType) {
                const comma = enriched.imageDataUrl.indexOf(',');
                const buffer =
                  comma >= 0 ? Buffer.from(enriched.imageDataUrl.slice(comma + 1), 'base64') : null;
                if (buffer) {
                  reply.header('X-Preview-Url', encodeURIComponent(enriched.url));
                  reply.header('X-Preview-Title', encodeURIComponent(enriched.title));
                  reply.header('X-Preview-Console-Errors', String(enriched.consoleErrorCount));
                  return reply.type(enriched.mimeType).send(buffer);
                }
              }
              return enriched;
            },
          );

          api.post<{ Params: { id: string } }>(
            '/plugins/preview/sessions/:id/stream-ticket',
            { schema: { params: sessionIdParamSchema } },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              const issued = host.issueStreamTicket({
                request: req,
                deviceId: entry.deviceId,
                resource: {
                  type: 'preview-session',
                  id: entry.id,
                  ...(entry.ownerId !== undefined && { ownerId: entry.ownerId }),
                },
                metadata: {
                  sessionId: entry.id,
                  deviceId: entry.deviceId,
                },
              });
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return {
                ...issued,
                wsPath: '/api/plugins/preview/ws',
                sessionId: entry.id,
                deviceId: entry.deviceId,
              };
            },
          );

          api.get<{ Params: { id: string }; Querystring: { intervalMs?: number } }>(
            '/plugins/preview/sessions/:id/stream',
            {
              schema: {
                params: sessionIdParamSchema,
                querystring: {
                  type: 'object',
                  additionalProperties: false,
                  properties: {
                    intervalMs: { type: 'integer', minimum: 250, maximum: 10000 },
                  },
                },
              },
            },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              const intervalMs = req.query.intervalMs ?? 1000;
              const deviceStream = await host.openDeviceStream(entry.deviceId, {
                pluginId: 'preview',
                streamType: 'frames',
                params: {
                  sessionId: entry.id,
                  intervalMs,
                  imageType: 'jpeg',
                },
                request: req,
              });

              reply.hijack();
              reply.raw.writeHead(200, {
                'Content-Type': 'text/event-stream; charset=utf-8',
                'Cache-Control': 'no-cache, no-store',
                Connection: 'keep-alive',
                'X-Content-Type-Options': 'nosniff',
              });

              let closed = false;
              const finish = () => {
                if (closed) return;
                closed = true;
                detachDecoder();
                entry.activeStreams.delete(deviceStream);
                entry.activeSseClosers.delete(finish);
                if (!deviceStream.closed) deviceStream.close(1000, 'sse closed');
                try {
                  reply.raw.end();
                } catch {
                  /* ignore */
                }
              };

              entry.activeStreams.add(deviceStream);
              entry.activeSseClosers.add(finish);

              const detachDecoder = attachFrameStreamDecoder(deviceStream, entry.local, {
                onFrame(frame) {
                  if (closed) return;
                  try {
                    reply.raw.write(`event: frame\ndata: ${JSON.stringify(frame)}\n\n`);
                  } catch {
                    finish();
                  }
                },
                onSessionClosed(reason) {
                  if (!closed) {
                    try {
                      reply.raw.write(
                        `event: closed\ndata: ${JSON.stringify({ reason: reason ?? 'session_closed' })}\n\n`,
                      );
                    } catch {
                      /* ignore */
                    }
                  }
                  finish();
                },
                onError(err) {
                  if (!closed) {
                    try {
                      reply.raw.write(`event: error\ndata: ${JSON.stringify(err)}\n\n`);
                    } catch {
                      /* ignore */
                    }
                  }
                },
              });

              deviceStream.onClose(() => finish());
              req.raw.on('close', () => finish());
            },
          );

          api.post<{ Params: { id: string }; Body: PreviewInteractInput }>(
            '/plugins/preview/sessions/:id/interact',
            {
              schema: {
                params: sessionIdParamSchema,
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['type'],
                  properties: {
                    type: {
                      type: 'string',
                      enum: [
                        'click',
                        'move',
                        'wheel',
                        'type',
                        'key',
                        'navigate',
                        'back',
                        'forward',
                        'reload',
                        'viewport',
                        'clear-console',
                      ],
                    },
                    x: { type: 'number' },
                    y: { type: 'number' },
                    button: { type: 'string', enum: ['left', 'right', 'middle'] },
                    clickCount: { type: 'integer', minimum: 1, maximum: 2 },
                    deltaX: { type: 'number' },
                    deltaY: { type: 'number' },
                    text: { type: 'string', maxLength: 2000 },
                    key: { type: 'string', maxLength: 64 },
                    url: { type: 'string', maxLength: 2048 },
                    host: { type: 'string', maxLength: 256 },
                    port: { type: 'number' },
                    path: { type: 'string', maxLength: 1024 },
                    viewport: { type: 'string', enum: ['desktop', 'mobile'] },
                  },
                },
              },
            },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'write');
              const extraBlockedPorts = extraBlockedPortsFor(api, req, entry.local);
              const frame = await host.callDevicePlugin<PreviewFrameResponse>(
                entry.deviceId,
                'preview',
                'session.interact',
                {
                  sessionId: entry.id,
                  input: req.body,
                  extraBlockedPorts,
                },
                { request: req },
              );
              const enriched: PreviewFrameResponse = {
                ...frame,
                deviceId: entry.deviceId,
                deviceName: entry.deviceName,
                local: entry.local,
              };
              entry.summary = {
                ...entry.summary,
                url: enriched.url,
                title: enriched.title,
                viewport: enriched.viewport,
                width: enriched.width,
                height: enriched.height,
                canGoBack: enriched.canGoBack,
                canGoForward: enriched.canGoForward,
                consoleErrorCount: enriched.consoleErrorCount,
                consoleErrors: enriched.consoleErrors,
                blockedRequests: enriched.blockedRequests,
                revision: enriched.revision,
                updatedAt: enriched.capturedAt,
              };
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return enriched;
            },
          );

          api.post<{ Params: { id: string }; Body: { x: number; y: number } }>(
            '/plugins/preview/sessions/:id/inspect',
            {
              schema: {
                params: sessionIdParamSchema,
                body: {
                  type: 'object',
                  additionalProperties: false,
                  required: ['x', 'y'],
                  properties: {
                    x: { type: 'number', minimum: 0, maximum: 1 },
                    y: { type: 'number', minimum: 0, maximum: 1 },
                  },
                },
              },
            },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              const picked = await host.callDevicePlugin<PreviewPickedElement>(
                entry.deviceId,
                'preview',
                'session.inspect',
                {
                  sessionId: entry.id,
                  x: req.body.x,
                  y: req.body.y,
                },
                { request: req },
              );
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return {
                ...picked,
                deviceId: entry.deviceId,
                deviceName: entry.deviceName,
              };
            },
          );

          api.post<{ Params: { id: string }; Body: { fullPage?: boolean } | undefined }>(
            '/plugins/preview/sessions/:id/snapshot',
            {
              schema: {
                params: sessionIdParamSchema,
                body: {
                  anyOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      additionalProperties: false,
                      properties: { fullPage: { type: 'boolean' } },
                    },
                  ],
                },
              },
            },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'read');
              const snapshot = await host.callDevicePlugin<PreviewSnapshotResponse>(
                entry.deviceId,
                'preview',
                'session.snapshot',
                {
                  sessionId: entry.id,
                  fullPage: req.body?.fullPage === true,
                },
                { request: req },
              );
              reply.header('Cache-Control', 'no-store');
              reply.header('X-Content-Type-Options', 'nosniff');
              return {
                ...snapshot,
                deviceId: entry.deviceId,
                deviceName: entry.deviceName,
              };
            },
          );

          api.delete<{ Params: { id: string } }>(
            '/plugins/preview/sessions/:id',
            { schema: { params: sessionIdParamSchema } },
            async (req, reply) => {
              const entry = await requireAuthorizedSession(req, req.params.id, 'write');
              evictSessionLocalState(entry.id);
              try {
                await host.callDevicePlugin(
                  entry.deviceId,
                  'preview',
                  'session.close',
                  { sessionId: entry.id },
                  { request: req },
                );
              } catch {
                /* device may already be offline or session already evicted */
              }
              releaseRemoteLeaseIfIdle(entry.deviceId);
              reply.header('Cache-Control', 'no-store');
              return {
                deleted: true,
                sessionId: req.params.id,
                activeSessions: sessionRegistry.size,
              };
            },
          );
        },
        { allowUserPrincipals: true },
      );

      return {
        async close() {
          for (const sid of [...sessionRegistry.keys()]) {
            const entry = evictSessionLocalState(sid);
            if (entry) {
              await host
                .callDevicePlugin(entry.deviceId, 'preview', 'session.close', {
                  sessionId: entry.id,
                })
                .catch(() => {});
            }
          }
          for (const lease of [...remoteLeases.values()]) {
            try {
              if (!lease.stream.closed) {
                lease.stream.sendControl({ type: 'close-all' });
                lease.stream.close(1000, 'hub shutting down');
              }
            } catch {
              /* ignore */
            }
          }
          remoteLeases.clear();
          wsHandle.revoke(undefined, 'hub shutting down');
        },
      };
    },
  };
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const webRoot = new URL(manifest.pierWeb, import.meta.url);
export const previewPlugin = createPreviewPlugin();
export default previewPlugin;
