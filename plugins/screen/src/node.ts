import { createConnection, type Socket } from 'node:net';
import { PierError } from '@ai-pier/core';
import type {
  PierDeviceStream,
  PierNodePluginCleanup,
  PierNodePluginHost,
  PierNodeStreamContext,
} from '@ai-pier/core/plugin';
import {
  assertAllowedPort,
  assertLoopbackHost,
  formatDisplayName,
  formatTargetLabel,
  isPortAllowed,
  isValidTcpPort,
  resolveAllowedPortSpecs,
  resolveBoundedIntOption,
  resolveDetectPorts,
  screenLimits,
  type LoopbackHost,
  type ScreenDetectParams,
  type ScreenDetectResult,
  type ScreenPluginOptions,
  type ScreenTarget,
} from './model.ts';
import { detectPassiveLoopbackListeners } from './passive-detect.ts';
import { loadLocalVncPasswdSync, RfbAutoAuthInterceptor } from './vnc-auto-auth.ts';

function asOptionalObject(params: unknown): Record<string, unknown> {
  if (params === undefined || params === null) return {};
  if (typeof params !== 'object' || Array.isArray(params)) {
    throw new PierError('invalid_request', 'Screen RPC 参数必须为对象。', 400);
  }
  return params as Record<string, unknown>;
}

/**
 * Safely probe a single loopback TCP port within <= 300ms and peek an RFB banner if emitted.
 * Uses a graceful TCP FIN (`socket.end()`) once a valid RFB banner is read so VNC servers
 * (such as TigerVNC / Xvnc) do not treat abrupt resets as failed security handshakes, while
 * guaranteeing deterministic socket cleanup via a short unref'd destroy fallback.
 */
async function probeLoopbackPort(
  host: LoopbackHost,
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  activeProbeSockets: Set<Socket>,
): Promise<ScreenTarget | undefined> {
  if (signal?.aborted) return undefined;
  return await new Promise<ScreenTarget | undefined>((resolve) => {
    let settled = false;
    let connected = false;
    let banner: Buffer = Buffer.alloc(0);
    const socket = createConnection({
      host,
      port,
      family: host === '::1' ? 6 : 4,
    });
    activeProbeSockets.add(socket);

    const removeTracked = () => {
      activeProbeSockets.delete(socket);
    };
    socket.once('close', removeTracked);

    const cleanup = (graceful: boolean) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (graceful && !socket.destroyed) {
        socket.removeAllListeners('data');
        socket.removeAllListeners('connect');
        socket.removeAllListeners('error');
        socket.on('error', () => {
          /* ignore late peer resets during graceful probe teardown */
        });
        const forceDestroyTimer = setTimeout(() => {
          if (!socket.destroyed) socket.destroy();
        }, 120);
        forceDestroyTimer.unref();
        socket.once('close', () => {
          clearTimeout(forceDestroyTimer);
        });
        socket.end();
        socket.unref();
        return;
      }
      socket.removeAllListeners();
      activeProbeSockets.delete(socket);
      if (!socket.destroyed) socket.destroy();
    };

    const finish = (result: ScreenTarget | undefined, graceful = false) => {
      if (settled) return;
      settled = true;
      cleanup(graceful);
      resolve(result);
    };

    const buildTarget = (rfbVersion?: string): ScreenTarget => {
      const display = formatDisplayName(port);
      return {
        id: host === '::1' ? `[::1]:${port}` : `${host}:${port}`,
        host,
        port,
        ...(display && { display }),
        ...(rfbVersion && { rfbVersion }),
        isRfb: Boolean(rfbVersion),
        discovery: 'probe',
        label: formatTargetLabel(host, port, display),
      };
    };

    const onAbort = () => finish(undefined);
    signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      if (connected) {
        // Port accepted TCP loopback connection, even if banner arrived slower than timeout.
        finish(buildTarget(undefined), true);
      } else {
        finish(undefined);
      }
    }, timeoutMs);
    timer.unref();

    socket.once('connect', () => {
      connected = true;
    });

    socket.on('data', (chunk: Buffer) => {
      banner = banner.byteLength === 0 ? chunk : Buffer.concat([banner, chunk]);
      const text = banner.subarray(0, 12).toString('ascii');
      if (banner.byteLength >= 4 && !text.startsWith('RFB ')) {
        // Connected service is actively speaking a non-RFB protocol; do not misreport as VNC.
        finish(undefined);
        return;
      }
      if (banner.byteLength >= 12) {
        const line = text.replace(/[\r\n]+$/, '');
        if (/^RFB \d{3}\.\d{3}$/.test(line)) {
          finish(buildTarget(line), true);
        } else {
          finish(undefined);
        }
      }
    });

    socket.once('error', () => finish(undefined));
    socket.once('close', () => {
      if (!settled) {
        finish(connected ? buildTarget(undefined) : undefined);
      }
    });
  });
}

async function detectPortAcrossLoopback(
  port: number,
  timeoutMs: number,
  signal: AbortSignal | undefined,
  activeProbeSockets: Set<Socket>,
): Promise<ScreenTarget | undefined> {
  const ipv4 = await probeLoopbackPort('127.0.0.1', port, timeoutMs, signal, activeProbeSockets);
  if (ipv4) return ipv4;
  if (signal?.aborted) return undefined;
  return await probeLoopbackPort('::1', port, Math.min(timeoutMs, 150), signal, activeProbeSockets);
}

interface DetectScanPayload {
  targets: ScreenTarget[];
  scannedPorts: number[];
  detectedAt: string;
}

interface CachedDetectEntry extends DetectScanPayload {
  expiresAt: number;
}

export function registerScreenNode(
  host: PierNodePluginHost,
  options: ScreenPluginOptions = {},
): PierNodePluginCleanup {
  const allowedPorts = resolveAllowedPortSpecs(options.allowedPorts, host.config.allowedPorts);
  const defaultDetectPorts = resolveDetectPorts(
    options.detectPorts,
    host.config.detectPorts,
    allowedPorts,
  );
  const defaultDetectTimeoutMs = resolveBoundedIntOption(
    options.detectTimeoutMs,
    host.config.detectTimeoutMs,
    screenLimits.defaultDetectTimeoutMs,
    20,
    screenLimits.maxDetectTimeoutMs,
    'detectTimeoutMs',
  );
  const detectCacheTtlMs = resolveBoundedIntOption(
    options.detectCacheTtlMs,
    host.config.detectCacheTtlMs,
    screenLimits.defaultDetectCacheTtlMs,
    0,
    screenLimits.maxDetectCacheTtlMs,
    'detectCacheTtlMs',
  );
  const rawDetectMode = options.detectMode ?? host.config.detectMode ?? 'passive';
  if (rawDetectMode !== 'passive' && rawDetectMode !== 'tcp') {
    throw new Error('Invalid screen plugin option: detectMode');
  }
  const detectMode: 'passive' | 'tcp' = rawDetectMode;
  const rawAutoVncPasswd = options.autoVncPasswd ?? host.config.autoVncPasswd ?? true;
  if (typeof rawAutoVncPasswd !== 'boolean' && typeof rawAutoVncPasswd !== 'string') {
    throw new Error('Invalid screen plugin option: autoVncPasswd');
  }
  const autoVncPasswd: boolean | string = rawAutoVncPasswd;
  const connectTimeoutMs = resolveBoundedIntOption(
    options.connectTimeoutMs,
    host.config.connectTimeoutMs,
    screenLimits.defaultConnectTimeoutMs,
    200,
    30_000,
    'connectTimeoutMs',
  );

  const activeSockets = new Set<Socket>();
  const activeProbeSockets = new Set<Socket>();
  const detectCache = new Map<string, CachedDetectEntry>();
  const inFlightDetects = new Map<string, Promise<DetectScanPayload>>();
  const autoAuthMismatchCache = new Set<string>();
  let closed = false;

  const cloneDetectResult = (deviceId: string, payload: DetectScanPayload): ScreenDetectResult => ({
    deviceId,
    deviceName: host.deviceName,
    targets: payload.targets.map((target) => ({ ...target })),
    scannedPorts: [...payload.scannedPorts],
    detectedAt: payload.detectedAt,
  });

  host.registerMethod<ScreenDetectParams, ScreenDetectResult>('detect', async (params, ctx) => {
    const obj = asOptionalObject(params);
    if (obj.refresh !== undefined && typeof obj.refresh !== 'boolean') {
      throw new PierError('invalid_request', 'refresh 参数必须为布尔值。', 400);
    }
    if (obj.force !== undefined && typeof obj.force !== 'boolean') {
      throw new PierError('invalid_request', 'force 参数必须为布尔值。', 400);
    }
    const forceRefresh = obj.refresh === true || obj.force === true;

    let candidatePorts = defaultDetectPorts;
    if (obj.ports !== undefined) {
      if (!Array.isArray(obj.ports) || obj.ports.length > screenLimits.maxDetectPortsPerCall) {
        throw new PierError(
          'invalid_request',
          `ports 必须为不超过 ${screenLimits.maxDetectPortsPerCall} 项的端口号数组。`,
          400,
        );
      }
      const unique = new Set<number>();
      for (const rawPort of obj.ports) {
        if (!isValidTcpPort(rawPort)) {
          throw new PierError('invalid_port', '探测端口号无效。', 400);
        }
        if (isPortAllowed(rawPort, allowedPorts)) {
          unique.add(rawPort);
        }
      }
      candidatePorts = [...unique];
    }

    let timeoutMs = defaultDetectTimeoutMs;
    if (obj.timeoutMs !== undefined) {
      if (
        typeof obj.timeoutMs !== 'number' ||
        !Number.isFinite(obj.timeoutMs) ||
        obj.timeoutMs < 20
      ) {
        throw new PierError('invalid_request', 'timeoutMs 参数无效。', 400);
      }
      timeoutMs = Math.min(Math.floor(obj.timeoutMs), screenLimits.maxDetectTimeoutMs);
    }

    const cacheKey = [...candidatePorts].sort((a, b) => a - b).join(',');
    const now = Date.now();
    if (!forceRefresh && detectCacheTtlMs > 0) {
      const cached = detectCache.get(cacheKey);
      if (cached && now < cached.expiresAt) {
        return cloneDetectResult(ctx.deviceId, cached);
      }
      const pending = inFlightDetects.get(cacheKey);
      if (pending) {
        const shared = await pending;
        return cloneDetectResult(ctx.deviceId, shared);
      }
    }

    const runProbe = async (): Promise<DetectScanPayload> => {
      const scanSignal = forceRefresh ? ctx.signal : undefined;
      let targets: ScreenTarget[] | undefined;
      if (detectMode === 'passive') {
        const passive = await detectPassiveLoopbackListeners(candidatePorts);
        if (passive !== null) {
          targets = [...passive.entries()]
            .map(([port, loopbackHost]): ScreenTarget => {
              const display = formatDisplayName(port);
              return {
                id: loopbackHost === '::1' ? `[::1]:${port}` : `${loopbackHost}:${port}`,
                host: loopbackHost,
                port,
                ...(display && { display }),
                isRfb: true,
                discovery: 'passive',
                label: formatTargetLabel(loopbackHost, port, display),
              };
            })
            .sort((a, b) => a.port - b.port);
        }
      }
      if (!targets) {
        const results = await Promise.all(
          candidatePorts.map((port) =>
            detectPortAcrossLoopback(port, timeoutMs, scanSignal, activeProbeSockets),
          ),
        );
        targets = results
          .filter((item): item is ScreenTarget => item !== undefined)
          .sort((a, b) => a.port - b.port);
      }
      const payload: DetectScanPayload = {
        targets,
        scannedPorts: [...candidatePorts],
        detectedAt: new Date().toISOString(),
      };
      if (detectCacheTtlMs > 0 && !closed && !scanSignal?.aborted) {
        detectCache.set(cacheKey, {
          ...payload,
          expiresAt: Date.now() + detectCacheTtlMs,
        });
      }
      return payload;
    };

    if (forceRefresh) {
      const fresh = await runProbe();
      return cloneDetectResult(ctx.deviceId, fresh);
    }

    const promise = runProbe();
    inFlightDetects.set(cacheKey, promise);
    try {
      const fresh = await promise;
      return cloneDetectResult(ctx.deviceId, fresh);
    } finally {
      if (inFlightDetects.get(cacheKey) === promise) {
        inFlightDetects.delete(cacheKey);
      }
    }
  });

  // Synchronous validation guarantees SSRF/port violations reject `openDeviceStream()` immediately
  // with a structured 403 PierError on both local Hub and remote DeviceNode.
  host.registerStreamHandler(
    'screen',
    (stream: PierDeviceStream, ctx: PierNodeStreamContext): void => {
      let targetHost: LoopbackHost;
      let targetPort: number;
      try {
        targetHost = assertLoopbackHost(ctx.params.host);
        targetPort = assertAllowedPort(ctx.params.port, allowedPorts);
      } catch (err) {
        const code = err instanceof PierError && err.status === 403 ? 4003 : 4000;
        const reason =
          err instanceof PierError
            ? `${err.code}: ${err.message}`
            : err instanceof Error
              ? err.message
              : 'screen target forbidden';
        if (!stream.closed) {
          stream.close(code, reason);
        }
        throw err;
      }

      const localPasswd = loadLocalVncPasswdSync(autoVncPasswd);
      const mismatchKey = localPasswd
        ? `${targetHost}:${targetPort}:${localPasswd.mtimeMs}`
        : undefined;
      let autoAuth: RfbAutoAuthInterceptor | null =
        localPasswd && mismatchKey && !autoAuthMismatchCache.has(mismatchKey)
          ? new RfbAutoAuthInterceptor(localPasswd.password)
          : null;

      const tcp = createConnection({
        host: targetHost,
        port: targetPort,
        family: targetHost === '::1' ? 6 : 4,
      });
      tcp.setNoDelay(true);
      activeSockets.add(tcp);

      let tornDown = false;
      let connected = false;
      let streamPaused = false;
      const highWaterBytes = stream.maxBufferedBytes || screenLimits.defaultMaxBufferedBytes;

      let offData: (() => void) | undefined;
      let offDrain: (() => void) | undefined;
      let offBackpressure: (() => void) | undefined;
      let offClose: (() => void) | undefined;

      const onAbort = () => teardown(1001, 'stream aborted');

      const connectTimer = setTimeout(() => {
        if (!connected) {
          teardown(4004, `vnc_connect_timeout: ${targetHost}:${targetPort}`);
        }
      }, connectTimeoutMs);
      connectTimer.unref();

      const teardown = (closeCode = 1000, closeReason = 'screen closed') => {
        if (tornDown) return;
        tornDown = true;
        clearTimeout(connectTimer);
        ctx.signal.removeEventListener('abort', onAbort);
        offData?.();
        offDrain?.();
        offBackpressure?.();
        offClose?.();
        autoAuth?.destroy();
        autoAuth = null;
        activeSockets.delete(tcp);
        tcp.removeAllListeners();
        if (!tcp.destroyed) {
          tcp.destroy();
        }
        if (!stream.closed) {
          stream.close(closeCode, closeReason);
        }
      };

      const sendToStream = (buf: Buffer): boolean => {
        if (buf.byteLength === 0 || tornDown || stream.closed) return true;
        return stream.send(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      };

      const writeToTcp = (buf: Buffer): void => {
        if (buf.byteLength === 0 || tornDown || tcp.destroyed) return;
        const ok = tcp.write(buf);
        if ((!ok || tcp.writableLength >= highWaterBytes) && !streamPaused) {
          streamPaused = true;
          stream.pause();
        }
      };

      if (ctx.signal.aborted || stream.closed) {
        teardown(1001, 'stream already closed');
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      tcp.once('connect', () => {
        connected = true;
        clearTimeout(connectTimer);
      });

      // Local VNC TCP -> PierDeviceStream (respects 512 KiB stream backpressure).
      tcp.on('data', (chunk: Buffer) => {
        if (tornDown || stream.closed) {
          teardown(1000, 'stream closed');
          return;
        }
        try {
          if (autoAuth) {
            const step = autoAuth.onServerBytes(chunk);
            if (step.authMismatch && mismatchKey) {
              autoAuthMismatchCache.add(mismatchKey);
              host.log('debug', 'pier.screen.auto_auth_mismatch', {
                deviceId: ctx.deviceId,
                port: targetPort,
              });
            }
            for (const sBuf of step.toServer) writeToTcp(sBuf);
            let backpressured = false;
            for (const cBuf of step.toClient) {
              if (!sendToStream(cBuf)) backpressured = true;
            }
            if (autoAuth.isPassthrough()) {
              autoAuth = null;
            }
            if (backpressured && !tcp.destroyed) {
              tcp.pause();
            }
            return;
          }
          const ok = sendToStream(chunk);
          if (!ok && !tcp.destroyed) {
            tcp.pause();
          }
        } catch (err) {
          host.log('warn', 'pier.screen.tcp_to_stream_failed', {
            deviceId: ctx.deviceId,
            port: targetPort,
            error: err instanceof Error ? err.message : String(err),
          });
          teardown(1011, 'stream send failed');
        }
      });

      offDrain = stream.onDrain(() => {
        if (!tornDown && !tcp.destroyed && !stream.backpressured) {
          tcp.resume();
        }
      });

      offBackpressure = stream.onBackpressure((paused) => {
        if (tornDown || tcp.destroyed) return;
        if (paused) {
          tcp.pause();
        } else {
          tcp.resume();
        }
      });

      // PierDeviceStream -> Local VNC TCP (respects TCP write buffer backpressure).
      offData = stream.onData((data) => {
        if (tornDown || tcp.destroyed) return;
        const buf =
          typeof data === 'string'
            ? Buffer.from(data, 'utf8')
            : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
        if (buf.byteLength === 0) return;
        if (autoAuth) {
          const step = autoAuth.onClientBytes(buf);
          for (const sBuf of step.toServer) writeToTcp(sBuf);
          for (const cBuf of step.toClient) {
            if (!sendToStream(cBuf) && !tcp.destroyed) tcp.pause();
          }
          if (autoAuth.isPassthrough()) {
            autoAuth = null;
          }
          return;
        }
        writeToTcp(buf);
      });

      tcp.on('drain', () => {
        if (tornDown || stream.closed) return;
        if (streamPaused) {
          streamPaused = false;
          stream.resume();
        }
      });

      tcp.once('end', () => teardown(1000, 'vnc server closed'));
      tcp.once('close', () => teardown(1000, 'vnc tcp closed'));
      tcp.on('error', (err) => {
        const errCode = (err as NodeJS.ErrnoException).code || 'TCP_ERROR';
        host.log('debug', 'pier.screen.tcp_error', {
          deviceId: ctx.deviceId,
          host: targetHost,
          port: targetPort,
          code: errCode,
        });
        teardown(4004, `vnc_connect_failed: ${errCode}`);
      });

      offClose = stream.onClose((info) => {
        teardown(info.code ?? 1000, info.reason ?? 'peer closed');
      });
    },
  );

  return {
    close() {
      closed = true;
      detectCache.clear();
      inFlightDetects.clear();
      for (const socket of [...activeSockets]) {
        if (!socket.destroyed) socket.destroy();
      }
      activeSockets.clear();
      for (const socket of [...activeProbeSockets]) {
        if (!socket.destroyed) socket.destroy();
      }
      activeProbeSockets.clear();
    },
  };
}
