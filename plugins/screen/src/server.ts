import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError, type Session } from '@ai-pier/core';
import type {
  PierDeviceStream,
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PierPluginWebSocketConnection,
} from '@ai-pier/core/plugin';
import {
  assertAllowedPort,
  assertLoopbackHost,
  normalizeWsCloseCode,
  resolveAllowedPortSpecs,
  resolveBoundedIntOption,
  screenLimits,
  type ScreenDetectResult,
  type ScreenDeviceStatusEntry,
  type ScreenPluginOptions,
  type ScreenStatusResponse,
  type ScreenTargetsResponse,
  type ScreenTicketRequestBody,
  type ScreenTicketResponse,
} from './model.ts';
import { RfbReadOnlyFilter } from './rfb-filter.ts';

interface WsSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  readonly _socket?: { pause?(): void; resume?(): void };
  send(
    data: Uint8Array | Buffer | string,
    options?: { binary?: boolean },
    cb?: (err?: Error) => void,
  ): void;
  close(code?: number, reason?: string): void;
  terminate(): void;
  on(event: string, listener: (...args: unknown[]) => void): this;
  off?(event: string, listener: (...args: unknown[]) => void): this;
  removeListener?(event: string, listener: (...args: unknown[]) => void): this;
}

const WS_OPEN = 1;
const sessionIdSchema = { type: 'string', minLength: 1, maxLength: 200 };
const deviceIdSchema = { type: 'string', minLength: 1, maxLength: 200 };
const refreshQuerySchema = { type: 'string', enum: ['1', 'true', '0', 'false'] };

function isTruthyQueryFlag(value: unknown): boolean {
  return value === true || value === 'true' || value === '1';
}

function setSecurityHeaders(reply: FastifyReply) {
  reply.header('Cache-Control', 'no-store');
  reply.header('X-Content-Type-Options', 'nosniff');
}

function rawWsMessageToBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) {
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  if (raw instanceof ArrayBuffer) {
    return Buffer.from(raw);
  }
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((item) => rawWsMessageToBuffer(item)));
  }
  if (typeof raw === 'string') {
    return Buffer.from(raw, 'utf8');
  }
  return Buffer.alloc(0);
}

function mapErrorToWsClose(err: unknown): { code: number; reason: string } {
  if (err instanceof PierError) {
    if (err.status === 403) return { code: 4003, reason: `${err.code}: ${err.message}` };
    if (err.status === 429) return { code: 4029, reason: `${err.code}: ${err.message}` };
    if (err.status === 404 || err.status === 501 || err.status === 503) {
      return { code: 4004, reason: `${err.code}: ${err.message}` };
    }
    return { code: 4000, reason: `${err.code}: ${err.message}` };
  }
  const msg = err instanceof Error ? err.message : String(err);
  return { code: 1011, reason: msg || 'screen tunnel failed' };
}

export function registerScreenServer(
  host: PierPluginServerHost,
  options: ScreenPluginOptions = {},
): { close(): Promise<void> } {
  const allowedPorts = resolveAllowedPortSpecs(options.allowedPorts, host.options.allowedPorts);
  const rpcTimeoutMs = resolveBoundedIntOption(
    options.rpcTimeoutMs,
    host.options.rpcTimeoutMs,
    screenLimits.defaultRpcTimeoutMs,
    500,
    120_000,
    'rpcTimeoutMs',
  );
  const connectTimeoutMs = resolveBoundedIntOption(
    options.connectTimeoutMs,
    host.options.connectTimeoutMs,
    screenLimits.defaultConnectTimeoutMs,
    500,
    60_000,
    'connectTimeoutMs',
  );
  const idleTimeoutMs = resolveBoundedIntOption(
    options.idleTimeoutMs,
    host.options.idleTimeoutMs,
    screenLimits.defaultIdleTimeoutMs,
    0,
    86_400_000,
    'idleTimeoutMs',
  );
  const maxBufferedBytes = resolveBoundedIntOption(
    options.maxBufferedBytes,
    host.options.maxBufferedBytes,
    screenLimits.defaultMaxBufferedBytes,
    4 * 1024,
    8 * 1024 * 1024,
    'maxBufferedBytes',
  );
  const lowWaterBytes = Math.max(1024, Math.floor(maxBufferedBytes / 2));

  const activeStreams = new Set<PierDeviceStream>();
  let cachedLocalDeviceId: string | undefined;

  async function resolveLocalDeviceId(): Promise<string> {
    if (cachedLocalDeviceId) return cachedLocalDeviceId;
    const devices = await host.listDevices();
    const local = devices.find((device) => device.local);
    if (!local) {
      throw new PierError('device_not_found', '无法解析本机设备标识。', 500);
    }
    cachedLocalDeviceId = local.id;
    return local.id;
  }

  async function findSessionById(sessionId: string): Promise<Session | undefined> {
    const catalog = await host.listSessions();
    const cached = catalog.sessions.find((item) => item.id === sessionId);
    if (cached) return cached;
    try {
      const detail = await host.readSession(sessionId, 1);
      return detail.session;
    } catch (error) {
      if (error instanceof PierError && error.status === 404) {
        return undefined;
      }
      throw error;
    }
  }

  function hasScreenPlugin(device: PierPluginDeviceInfo): boolean {
    return device.plugins.some(
      (plugin) =>
        plugin.id === 'screen' &&
        (plugin.methods?.includes('detect') ?? false) &&
        (plugin.streams?.includes('screen') ?? false),
    );
  }

  async function probeDeviceTargets(
    device: PierPluginDeviceInfo,
    options?: { request?: FastifyRequest; refresh?: boolean },
  ): Promise<{
    pluginAvailable: boolean;
    targets: ScreenDetectResult['targets'];
    scannedPorts: number[];
    detectedAt: string;
    error?: string;
  }> {
    const now = new Date().toISOString();
    if (!device.online) {
      return {
        pluginAvailable: false,
        targets: [],
        scannedPorts: [],
        detectedAt: now,
        error: 'device_offline',
      };
    }
    if (!hasScreenPlugin(device)) {
      return {
        pluginAvailable: false,
        targets: [],
        scannedPorts: [],
        detectedAt: now,
        error: 'plugin_unavailable_on_device',
      };
    }
    try {
      const detected = await host.callDevicePlugin<ScreenDetectResult>(
        device.id,
        'screen',
        'detect',
        options?.refresh ? { refresh: true } : {},
        {
          ...(options?.request && { request: options.request }),
          timeoutMs: rpcTimeoutMs,
        },
      );
      return {
        pluginAvailable: true,
        targets: detected.targets,
        scannedPorts: detected.scannedPorts,
        detectedAt: detected.detectedAt,
      };
    } catch (err) {
      if (
        err instanceof PierError &&
        (err.code === 'plugin_unavailable_on_device' || err.code === 'device_offline')
      ) {
        return {
          pluginAvailable: false,
          targets: [],
          scannedPorts: [],
          detectedAt: now,
          error: err.code,
        };
      }
      throw err;
    }
  }

  const wsHandle = host.registerWebSocket(
    'ws',
    async (conn: PierPluginWebSocketConnection) => {
      const socket = conn.socket as WsSocketLike;
      const meta = conn.ticket?.metadata;
      const targetDeviceId = conn.deviceId;
      if (!targetDeviceId || !meta) {
        conn.close(4000, 'invalid_screen_ticket');
        return;
      }

      let targetHost: '127.0.0.1' | '::1';
      let targetPort: number;
      try {
        targetHost = assertLoopbackHost(meta.host);
        targetPort = assertAllowedPort(meta.port, allowedPorts);
      } catch (err) {
        const mapped = mapErrorToWsClose(err);
        conn.close(mapped.code, mapped.reason);
        return;
      }

      const readOnly = meta.readOnly !== false;
      const filter = readOnly ? new RfbReadOnlyFilter() : undefined;

      // Capture any early browser frames while the outbound device stream is establishing.
      const pendingClientFrames: Buffer[] = [];
      let pendingClientBytes = 0;
      let streamRef: PierDeviceStream | undefined;
      let cleanedUp = false;
      let outboundPaused = false;
      let inboundPaused = false;

      const cleanupAll = (code = 1000, reason = 'screen closed') => {
        if (cleanedUp) return;
        cleanedUp = true;
        pendingClientFrames.length = 0;
        pendingClientBytes = 0;
        if (inboundPaused) {
          inboundPaused = false;
          socket._socket?.resume?.();
        }
        const stream = streamRef;
        streamRef = undefined;
        if (stream) {
          activeStreams.delete(stream);
          if (!stream.closed) {
            stream.close(normalizeWsCloseCode(code), reason);
          }
        }
        conn.close(normalizeWsCloseCode(code), reason);
      };

      const sendToStream = (stream: PierDeviceStream, payload: Buffer) => {
        if (cleanedUp || stream.closed || payload.byteLength === 0) return;
        try {
          const ok = stream.send(
            new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength),
          );
          if (!ok && !inboundPaused) {
            inboundPaused = true;
            socket._socket?.pause?.();
          }
        } catch (err) {
          host.log('warn', 'pier.screen.ws_to_stream_failed', {
            deviceId: targetDeviceId,
            error: err instanceof Error ? err.message : String(err),
          });
          cleanupAll(1011, 'stream send failed');
        }
      };

      const handleClientBuffer = (stream: PierDeviceStream, buf: Buffer) => {
        if (cleanedUp || stream.closed || buf.byteLength === 0) return;
        if (!filter) {
          sendToStream(stream, buf);
          return;
        }
        const filtered = filter.processClientBytes(buf);
        for (const chunk of filtered.forward) {
          sendToStream(stream, chunk);
        }
        if (filtered.error) {
          host.log('warn', 'pier.screen.readonly_protocol_violation', {
            deviceId: targetDeviceId,
            reason: filtered.error,
          });
          cleanupAll(4008, 'readonly_protocol_violation');
        }
      };

      const onSocketMessage = (raw: unknown) => {
        if (cleanedUp) return;
        const buf = rawWsMessageToBuffer(raw);
        if (buf.byteLength === 0) return;
        if (streamRef) {
          handleClientBuffer(streamRef, buf);
          return;
        }
        pendingClientBytes += buf.byteLength;
        if (pendingClientBytes > screenLimits.maxEarlyClientBytes) {
          cleanupAll(4008, 'early_frame_limit_exceeded');
          return;
        }
        pendingClientFrames.push(buf);
      };

      socket.on('message', onSocketMessage);
      conn.onClose((info) => {
        cleanupAll(info.code ?? 1000, info.reason ?? 'client closed');
      });

      let stream: PierDeviceStream;
      try {
        stream = await host.openDeviceStream(targetDeviceId, {
          streamType: 'screen',
          params: {
            host: targetHost,
            port: targetPort,
          },
          maxBufferedBytes,
          idleTimeoutMs,
          connectTimeoutMs,
          signal: conn.signal,
        });
      } catch (err) {
        const mapped = mapErrorToWsClose(err);
        cleanupAll(mapped.code, mapped.reason);
        return;
      }

      if (cleanedUp || conn.signal.aborted || socket.readyState !== WS_OPEN) {
        if (!stream.closed) stream.close(1000, 'client closed before stream ready');
        cleanupAll(1000, 'client closed before stream ready');
        return;
      }

      streamRef = stream;
      activeStreams.add(stream);

      stream.onDrain(() => {
        if (!cleanedUp && inboundPaused && !stream.backpressured) {
          inboundPaused = false;
          socket._socket?.resume?.();
        }
      });

      stream.onBackpressure((paused) => {
        if (cleanedUp) return;
        if (paused && !inboundPaused) {
          inboundPaused = true;
          socket._socket?.pause?.();
        } else if (!paused && inboundPaused) {
          inboundPaused = false;
          socket._socket?.resume?.();
        }
      });

      stream.onData((data) => {
        if (cleanedUp || socket.readyState !== WS_OPEN) return;
        const buf =
          typeof data === 'string'
            ? Buffer.from(data, 'utf8')
            : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        if (buf.byteLength === 0) return;

        if (filter) {
          filter.observeServerBytes(buf);
          if (filter.hasPendingClientBytes()) {
            const drained = filter.drainPendingClientBytes();
            for (const chunk of drained.forward) {
              sendToStream(stream, chunk);
            }
            if (drained.error) {
              host.log('warn', 'pier.screen.readonly_protocol_violation', {
                deviceId: targetDeviceId,
                reason: drained.error,
              });
              cleanupAll(4008, 'readonly_protocol_violation');
              return;
            }
          }
        }

        const shouldPause = socket.bufferedAmount + buf.byteLength >= maxBufferedBytes;
        if (shouldPause && !outboundPaused) {
          outboundPaused = true;
          stream.pause();
        }

        try {
          socket.send(buf, { binary: true }, (err) => {
            if (err) {
              cleanupAll(1011, 'ws send error');
              return;
            }
            if (!cleanedUp && outboundPaused && socket.bufferedAmount <= lowWaterBytes) {
              outboundPaused = false;
              stream.resume();
            }
          });
        } catch {
          cleanupAll(1011, 'ws send error');
        }
      });

      stream.onClose((info) => {
        cleanupAll(info.code ?? 1000, info.reason ?? 'vnc stream closed');
      });

      // Flush any early frames queued while opening the outbound tunnel.
      if (pendingClientFrames.length > 0) {
        const queued = pendingClientFrames.splice(0);
        pendingClientBytes = 0;
        for (const buf of queued) {
          if (cleanedUp || stream.closed) break;
          handleClientBuffer(stream, buf);
        }
      }
    },
    {
      allowUserPrincipals: true,
      requireTicket: true,
      ticketQueryParam: 'ticket',
    },
  );

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      api.addHook('preClose', async () => {
        wsHandle.revoke(undefined, 'server stopping');
        for (const stream of [...activeStreams]) {
          stream.close(1001, 'server stopping');
        }
        activeStreams.clear();
      });

      api.get<{ Querystring: { sessionId?: string; deviceId?: string; refresh?: string } }>(
        '/plugins/screen/targets',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                sessionId: sessionIdSchema,
                deviceId: deviceIdSchema,
                refresh: refreshQuerySchema,
              },
            },
          },
        },
        async (req, reply): Promise<ScreenTargetsResponse> => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('screen_access_denied', '远程屏幕能力仅限已认证用户访问。', 403);
          }

          const rawSessionId = req.query.sessionId?.trim();
          const rawDeviceId = req.query.deviceId?.trim();
          const forceRefresh = isTruthyQueryFlag(req.query.refresh);

          if (rawSessionId) {
            // Authorize BEFORE looking up session to eliminate existence oracles.
            const canRead = await host.authorizeSession(req, 'read', rawSessionId);
            if (!canRead) {
              throw new PierError(
                'screen_access_denied',
                '当前账号无权查看该会话的远程桌面。',
                403,
              );
            }
            const session = await findSessionById(rawSessionId);
            if (!session) {
              throw new PierError('session_not_found', `未找到会话：${rawSessionId}`, 404);
            }
            const targetDeviceId = session.device?.id ?? (await resolveLocalDeviceId());
            const [devices, canControl] = await Promise.all([
              host.listDevices(),
              host.authorizeSession(req, 'reply', rawSessionId),
            ]);
            const device = devices.find((d) => d.id === targetDeviceId);
            if (!device) {
              throw new PierError('device_not_found', `未找到目标设备：${targetDeviceId}`, 404);
            }
            const probe = await probeDeviceTargets(device, { refresh: forceRefresh });
            setSecurityHeaders(reply);
            return {
              deviceId: device.id,
              deviceName: device.name,
              local: device.local,
              online: device.online,
              sessionId: session.id,
              canControl,
              pluginAvailable: probe.pluginAvailable,
              targets: probe.targets,
              scannedPorts: probe.scannedPorts,
              detectedAt: probe.detectedAt,
            };
          }

          const visibleDevices = await host.listDevices({ request: req });
          let device: PierPluginDeviceInfo | undefined;
          if (rawDeviceId) {
            device = visibleDevices.find((d) => d.id === rawDeviceId);
            if (!device) {
              if (principal.role === 'admin') {
                throw new PierError('device_not_found', `未找到目标设备：${rawDeviceId}`, 404);
              }
              throw new PierError('device_access_denied', '当前账号无权访问该设备。', 403);
            }
          } else {
            device =
              visibleDevices.find((d) => d.local) ??
              visibleDevices.find((d) => d.online && hasScreenPlugin(d)) ??
              visibleDevices[0];
            if (!device) {
              throw new PierError('device_not_found', '当前账号下没有可用设备。', 404);
            }
          }

          const canControl =
            principal.role === 'admin' ||
            device.ownerId === principal.id ||
            (await host.authorizeResource(req, 'write', {
              type: 'device',
              id: device.id,
              ...(device.ownerId && { ownerId: device.ownerId }),
            }));

          const probe = await probeDeviceTargets(device, {
            request: req,
            refresh: forceRefresh,
          });
          setSecurityHeaders(reply);
          return {
            deviceId: device.id,
            deviceName: device.name,
            local: device.local,
            online: device.online,
            canControl,
            pluginAvailable: probe.pluginAvailable,
            targets: probe.targets,
            scannedPorts: probe.scannedPorts,
            detectedAt: probe.detectedAt,
          };
        },
      );

      api.get<{ Querystring: { refresh?: string } }>(
        '/plugins/screen/status',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                refresh: refreshQuerySchema,
              },
            },
          },
        },
        async (req, reply): Promise<ScreenStatusResponse> => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('screen_access_denied', '远程屏幕能力仅限已认证用户访问。', 403);
          }
          const forceRefresh = isTruthyQueryFlag(req.query.refresh);
          const visibleDevices = await host.listDevices({ request: req });
          const entries = await Promise.all(
            visibleDevices.map(async (device): Promise<ScreenDeviceStatusEntry> => {
              const probe = await probeDeviceTargets(device, {
                request: req,
                refresh: forceRefresh,
              });
              return {
                deviceId: device.id,
                deviceName: device.name,
                local: device.local,
                online: device.online,
                pluginAvailable: probe.pluginAvailable,
                targets: probe.targets,
                ...(probe.error && { error: probe.error }),
              };
            }),
          );
          setSecurityHeaders(reply);
          return {
            devices: entries,
            checkedAt: new Date().toISOString(),
          };
        },
      );

      api.post<{ Body: ScreenTicketRequestBody }>(
        '/plugins/screen/ticket',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['port'],
              properties: {
                sessionId: sessionIdSchema,
                deviceId: deviceIdSchema,
                host: { type: 'string', minLength: 1, maxLength: 128 },
                port: { type: 'integer', minimum: 1, maximum: 65535 },
                readOnly: { type: 'boolean' },
              },
            },
          },
        },
        async (req, reply): Promise<ScreenTicketResponse> => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError(
              'screen_access_denied',
              '签发远程桌面票据需要已认证用户身份。',
              403,
            );
          }

          const targetHost = assertLoopbackHost(req.body.host);
          const targetPort = assertAllowedPort(req.body.port, allowedPorts);
          const readOnly = req.body.readOnly !== false;
          const rawSessionId = req.body.sessionId?.trim();
          const rawDeviceId = req.body.deviceId?.trim();

          let targetDeviceId: string;

          if (rawSessionId) {
            // Authorize BEFORE session lookup to prevent session existence oracle.
            const requiredAction = readOnly ? 'read' : 'reply';
            const allowed = await host.authorizeSession(req, requiredAction, rawSessionId);
            if (!allowed) {
              throw new PierError(
                readOnly ? 'screen_access_denied' : 'screen_control_denied',
                readOnly
                  ? '当前账号无权观摩该会话的远程桌面。'
                  : '交互式远程控制需要管理员或该会话的 reply 权限。',
                403,
              );
            }
            const session = await findSessionById(rawSessionId);
            if (!session) {
              throw new PierError('session_not_found', `未找到会话：${rawSessionId}`, 404);
            }
            targetDeviceId = session.device?.id ?? (await resolveLocalDeviceId());
          } else {
            const visibleDevices = await host.listDevices({ request: req });
            if (rawDeviceId) {
              const found = visibleDevices.find((d) => d.id === rawDeviceId);
              if (!found) {
                if (principal.role === 'admin') {
                  throw new PierError('device_not_found', `未找到目标设备：${rawDeviceId}`, 404);
                }
                throw new PierError('device_access_denied', '当前账号无权访问该设备。', 403);
              }
              if (principal.role !== 'admin' && found.ownerId !== principal.id) {
                const ok = await host.authorizeResource(req, readOnly ? 'read' : 'write', {
                  type: 'device',
                  id: found.id,
                  ...(found.ownerId && { ownerId: found.ownerId }),
                });
                if (!ok) {
                  throw new PierError(
                    readOnly ? 'screen_access_denied' : 'screen_control_denied',
                    '当前账号无权访问该设备的远程桌面。',
                    403,
                  );
                }
              }
              targetDeviceId = found.id;
            } else {
              if (principal.role !== 'admin') {
                throw new PierError(
                  'invalid_request',
                  '非管理员请求必须提供 sessionId 或 deviceId。',
                  400,
                );
              }
              targetDeviceId = await resolveLocalDeviceId();
            }
          }

          const allDevices = await host.listDevices();
          const device = allDevices.find((d) => d.id === targetDeviceId);
          if (!device) {
            throw new PierError('device_not_found', `未找到目标设备：${targetDeviceId}`, 404);
          }
          if (!device.online) {
            throw new PierError('device_offline', '目标设备当前离线，无法建立远程桌面隧道。', 503);
          }
          if (!hasScreenPlugin(device)) {
            throw new PierError(
              'plugin_unavailable_on_device',
              '目标设备未安装或未启用 @ai-pier/plugin-screen 插件。',
              501,
            );
          }

          const issued = host.issueStreamTicket({
            request: req,
            deviceId: targetDeviceId,
            ttlMs: screenLimits.ticketTtlMs,
            metadata: {
              host: targetHost,
              port: targetPort,
              readOnly,
              ...(rawSessionId && { sessionId: rawSessionId }),
            },
          });

          setSecurityHeaders(reply);
          return {
            ticket: issued.ticket,
            expiresAt: issued.expiresAt,
            ttlMs: issued.ttlMs,
            deviceId: targetDeviceId,
            host: targetHost,
            port: targetPort,
            readOnly,
            wsPath: '/api/plugins/screen/ws',
          };
        },
      );
    },
    { allowUserPrincipals: true },
  );

  return {
    async close() {
      wsHandle.revoke(undefined, 'plugin closing');
      for (const stream of [...activeStreams]) {
        stream.close(1001, 'plugin closing');
      }
      activeStreams.clear();
    },
  };
}
