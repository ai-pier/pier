import { PierError } from '@ai-pier/core';
import type {
  PierDeviceStream,
  PierNodePluginCleanup,
  PierNodePluginHost,
} from '@ai-pier/core/plugin';
import { PreviewEngine, type PreviewEngineOptions } from './engine.ts';
import {
  previewLimits,
  type CreatePreviewSessionInput,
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
  resolvePreviewTargetInput,
  validatePreviewUrl,
  type PreviewSecurityPolicy,
} from './security.ts';
import { discoverLocalTargets } from './targets.ts';

export interface PreviewNodeOptions extends PreviewEngineOptions {
  /** Additional local ports blocked from preview (merged with Pier's own listening ports). */
  blockedPorts?: readonly number[];
  /** Optional explicitly-confirmed privileged loopback ports (< 1024) permitted for preview. */
  allowedPorts?: readonly number[];
}

export interface PreviewFrameStreamMeta {
  seq: number;
  sessionId: string;
  deviceId: string;
  deviceName: string;
  mode: PreviewFrameResponse['mode'];
  url: string;
  title: string;
  viewport: PreviewFrameResponse['viewport'];
  width: number;
  height: number;
  canGoBack: boolean;
  canGoForward: boolean;
  consoleErrorCount: number;
  consoleErrors: PreviewFrameResponse['consoleErrors'];
  blockedRequests: number;
  revision: number;
  capturedAt: string;
  mimeType?: PreviewFrameResponse['mimeType'];
  fallbackReason?: string;
  sandboxMeta?: {
    status: number;
    contentType: string;
    truncated: boolean;
    reason?: string;
  };
  encoding: 'binary' | 'utf8' | 'none';
  byteLength: number;
  chunkCount: number;
}

const DEFAULT_PIER_PORT = 4477;

const ALLOWED_PROXY_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

const ALLOWED_PROXY_REQUEST_HEADERS = new Set([
  'accept',
  'accept-language',
  'cache-control',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'x-requested-with',
]);

const STRIPPED_PROXY_RESPONSE_HEADERS = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'set-cookie',
  'strict-transport-security',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function readNumberList(value: unknown): number[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is number => typeof item === 'number' && Number.isInteger(item));
}

function sanitizeRequestHeaders(raw?: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [key, val] of Object.entries(raw)) {
    if (typeof val !== 'string') continue;
    const lower = key.trim().toLowerCase();
    if (!lower || /[\r\n\0]/.test(lower) || /[\r\n\0]/.test(val)) continue;
    if (lower.startsWith('x-pier-') || lower.startsWith('x-forwarded-')) continue;
    if (ALLOWED_PROXY_REQUEST_HEADERS.has(lower)) {
      out[lower] = val.slice(0, 2048);
    }
  }
  return out;
}

function sanitizeResponseHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (STRIPPED_PROXY_RESPONSE_HEADERS.has(lower)) return;
    out[lower] = value;
  });
  return out;
}

/**
 * Execute a strictly-controlled loopback-only HTTP proxy fetch on the local device.
 * Enforces identical SSRF protections (loopback host allowlist, explicit non-self port,
 * manual redirect hop re-validation) and a strict response body size cap.
 */
export async function proxyLoopbackHttp(
  input: PreviewProxyHttpInput,
  policy: PreviewSecurityPolicy = {},
  signal?: AbortSignal,
): Promise<PreviewProxyHttpResponse> {
  const target = resolvePreviewTargetInput(
    { url: input.url, host: input.host, port: input.port, path: input.path },
    policy,
  );
  const method = (input.method ?? 'GET').toUpperCase();
  if (!ALLOWED_PROXY_METHODS.has(method)) {
    throw new PierError('invalid_request', `不支持的代理 HTTP 方法：${method}`, 400);
  }
  const reqHeaders = sanitizeRequestHeaders(input.headers);
  let reqBody: Buffer | undefined;
  if (input.bodyBase64 !== undefined && input.bodyBase64 !== '') {
    if (method === 'GET' || method === 'HEAD') {
      throw new PierError('invalid_request', `${method} 请求不能携带请求体。`, 400);
    }
    if (typeof input.bodyBase64 !== 'string') {
      throw new PierError('invalid_request', 'bodyBase64 必须为字符串。', 400);
    }
    const decoded = Buffer.from(input.bodyBase64, 'base64');
    if (decoded.byteLength > previewLimits.maxProxyRequestBytes) {
      throw new PierError('preview_payload_too_large', '代理请求体超过 1 MiB 大小上限。', 413);
    }
    reqBody = decoded;
  }

  const requestedMax =
    typeof input.maxBytes === 'number' && Number.isFinite(input.maxBytes) && input.maxBytes > 0
      ? Math.floor(input.maxBytes)
      : previewLimits.maxProxyBytes;
  const maxBytes = Math.max(1, Math.min(requestedMax, previewLimits.maxProxyBytes));
  const overflowMode = input.overflowMode === 'truncate' ? 'truncate' : 'error';

  let currentUrl = target.url;
  let currentMethod = method;
  let currentBody = reqBody;
  let response: Response | undefined;

  for (let hop = 0; hop <= previewLimits.maxRedirects; hop++) {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) {
        throw new PierError('preview_aborted', '代理请求已取消。', 499);
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), previewLimits.proxyTimeoutMs);
    timer.unref();
    try {
      response = await fetch(currentUrl, {
        method: currentMethod,
        redirect: 'manual',
        headers: reqHeaders,
        ...(currentBody !== undefined ? { body: new Uint8Array(currentBody) } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      if (signal?.aborted) {
        throw new PierError('preview_aborted', '代理请求已取消。', 499);
      }
      const msg = error instanceof Error ? error.message : String(error);
      throw new PierError(
        'preview_unreachable',
        `无法连接到目标设备本地服务 ${currentUrl}（${msg}）。请确认开发服务正在运行。`,
        502,
      );
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) break;
      let nextRaw: string;
      try {
        nextRaw = new URL(location, currentUrl).toString();
      } catch {
        throw new PierError('preview_target_forbidden', `禁止的重定向地址：${location}`, 403);
      }
      // Every redirect hop MUST pass strict loopback + non-self-port validation!
      currentUrl = validatePreviewUrl(nextRaw, policy).url;
      if (response.status === 301 || response.status === 302 || response.status === 303) {
        if (currentMethod !== 'GET' && currentMethod !== 'HEAD') {
          currentMethod = 'GET';
          currentBody = undefined;
        }
      }
      continue;
    }
    break;
  }

  if (!response) {
    throw new PierError('preview_unreachable', '未能获取目标设备本地服务响应。', 502);
  }

  const declaredLenHeader = response.headers.get('content-length');
  if (declaredLenHeader && overflowMode === 'error') {
    const declaredLen = Number(declaredLenHeader);
    if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new PierError(
        'preview_response_too_large',
        `目标响应体大小（${declaredLen} bytes）超过预览代理上限（${maxBytes} bytes）。`,
        413,
      );
    }
  }

  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  if (response.body) {
    const reader = response.body.getReader();
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (total + value.byteLength > maxBytes) {
          if (overflowMode === 'truncate') {
            const remain = maxBytes - total;
            if (remain > 0) {
              chunks.push(value.subarray(0, remain));
              total += remain;
            }
            truncated = true;
            await reader.cancel().catch(() => {});
            break;
          }
          await reader.cancel().catch(() => {});
          throw new PierError(
            'preview_response_too_large',
            `目标响应体超过预览代理上限（${maxBytes} bytes）。`,
            413,
          );
        }
        chunks.push(value);
        total += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
  }

  const bodyBuf = Buffer.concat(chunks, total);
  const contentType = response.headers.get('content-type') || 'application/octet-stream';
  return {
    status: response.status,
    statusText: response.statusText || '',
    finalUrl: currentUrl,
    contentType,
    headers: sanitizeResponseHeaders(response.headers),
    bodyBase64: bodyBuf.toString('base64'),
    byteLength: bodyBuf.byteLength,
    truncated,
  };
}

function attachDeviceToSummary(
  summary: PreviewSessionSummary,
  deviceId: string,
  deviceName: string,
): PreviewSessionSummary {
  return {
    ...summary,
    deviceId,
    deviceName,
  };
}

function attachDeviceToFrame(
  frame: PreviewFrameResponse,
  deviceId: string,
  deviceName: string,
): PreviewFrameResponse {
  return {
    ...frame,
    deviceId,
    deviceName,
  };
}

function attachDeviceToSnapshot(
  snapshot: PreviewSnapshotResponse,
  deviceId: string,
  deviceName: string,
): PreviewSnapshotResponse {
  return {
    ...snapshot,
    deviceId,
    deviceName,
  };
}

function attachDeviceToPickedElement(
  picked: PreviewPickedElement,
  deviceId: string,
  deviceName: string,
): PreviewPickedElement {
  return {
    ...picked,
    deviceId,
    deviceName,
  };
}

async function sendChunkedPayload(
  stream: PierDeviceStream,
  payload: Uint8Array,
  signal: AbortSignal,
): Promise<boolean> {
  const chunkSize = previewLimits.streamChunkBytes;
  for (let offset = 0; offset < payload.byteLength; offset += chunkSize) {
    if (stream.closed || signal.aborted) return false;
    const end = Math.min(payload.byteLength, offset + chunkSize);
    const slice = payload.subarray(offset, end);
    const ok = stream.send(slice);
    if (!ok) {
      try {
        await stream.waitForDrain(signal);
      } catch {
        return false;
      }
    }
  }
  return true;
}

/**
 * Register the isomorphic `PierPlugin.node(host)` side for `@ai-pier/plugin-preview`.
 * Runs identically on both the local Hub and paired remote DeviceNodes:
 * - Controlled loopback HTTP proxy RPC (`proxy.http`)
 * - Loopback target discovery (`targets`)
 * - Headless Chromium / sandbox preview engine RPCs (`session.*`)
 * - Outbound binary frame stream tunnel (`frames` via `openDeviceStream`)
 * - Lifecycle lease stream (`lease` via `openDeviceStream`) for instant disconnect teardown
 */
export function registerPreviewNode(
  host: PierNodePluginHost,
  options: PreviewNodeOptions = {},
): PierNodePluginCleanup {
  const executablePath =
    options.executablePath ??
    (typeof host.config.executablePath === 'string' ? host.config.executablePath : undefined);
  const disableHeadless =
    options.disableHeadless ??
    (typeof host.config.disableHeadless === 'boolean' ? host.config.disableHeadless : undefined);
  const maxSessions =
    options.maxSessions ??
    (typeof host.config.maxSessions === 'number' ? host.config.maxSessions : undefined);

  const configuredBlockedPorts = [
    ...(options.blockedPorts ?? []),
    ...readNumberList(host.config.blockedPorts),
  ];
  const configuredAllowedPorts = [
    ...(options.allowedPorts ?? []),
    ...readNumberList(host.config.allowedPorts),
  ];
  const allowedSet = new Set(configuredAllowedPorts);

  const effectiveMaxSessions = maxSessions ?? previewLimits.maxSessions;
  let pendingEvictedIds: string[] | null = null;
  const engine = new PreviewEngine({
    executablePath,
    disableHeadless,
    maxSessions: effectiveMaxSessions,
    onSessionEvicted: (evictedId) => {
      removeSessionFromLeases(evictedId);
      pendingEvictedIds?.push(evictedId);
    },
    log: (level, msg, fields) => host.log(level, msg, fields),
  });

  // Track remote leases: leaseId -> Set<sessionId>. When a lease stream closes (Hub or Node
  // disconnects), all sessions bound to that lease are immediately destroyed with 0 leaks.
  const leasedSessions = new Map<string, Set<string>>();

  function securityPolicyForNode(extraBlockedPorts?: unknown): PreviewSecurityPolicy {
    const blocked = new Set<number>(configuredBlockedPorts);
    const envPort = Number(process.env.PIER_PORT);
    if (Number.isInteger(envPort) && envPort >= 1 && envPort <= previewLimits.maxPort) {
      blocked.add(envPort);
    }
    if (!allowedSet.has(DEFAULT_PIER_PORT)) {
      blocked.add(DEFAULT_PIER_PORT);
    }
    for (const port of readNumberList(extraBlockedPorts)) {
      if (port >= 1 && port <= previewLimits.maxPort) blocked.add(port);
    }
    return {
      blockedPorts: blocked,
      allowedPorts: configuredAllowedPorts,
    };
  }

  async function releaseLease(leaseId: string): Promise<void> {
    const ids = leasedSessions.get(leaseId);
    if (!ids) return;
    leasedSessions.delete(leaseId);
    for (const sessionId of [...ids]) {
      await engine.closeSession(sessionId).catch(() => {});
    }
  }

  function removeSessionFromLeases(sessionId: string): void {
    for (const set of leasedSessions.values()) {
      set.delete(sessionId);
    }
  }

  host.registerMethod<{ extraBlockedPorts?: number[] }, PreviewTargetsResponse>(
    'targets',
    async (params) => {
      const policy = securityPolicyForNode(params?.extraBlockedPorts);
      const excludedPorts = new Set<number>(policy.blockedPorts ?? []);
      const [availability, discovered] = await Promise.all([
        engine.checkHeadlessAvailability(),
        discoverLocalTargets({ excludedPorts }),
      ]);
      const targets = discovered.map((item) => ({ ...item, deviceId: host.deviceId }));
      const sessions = engine
        .listSessions()
        .map((entry) => attachDeviceToSummary(entry.summary, host.deviceId, host.deviceName));
      return {
        deviceId: host.deviceId,
        deviceName: host.deviceName,
        mode: availability.available ? 'headless' : 'sandbox',
        headlessAvailable: availability.available,
        ...(availability.reason ? { headlessReason: availability.reason } : {}),
        excludedPorts: [...excludedPorts].sort((a, b) => a - b),
        targets,
        sessions,
      };
    },
  );

  host.registerMethod<
    PreviewProxyHttpInput & { extraBlockedPorts?: number[] },
    PreviewProxyHttpResponse
  >('proxy.http', async (params, ctx) => {
    const input = (params ?? {}) as PreviewProxyHttpInput & { extraBlockedPorts?: number[] };
    const policy = securityPolicyForNode(input.extraBlockedPorts);
    const result = await proxyLoopbackHttp(input, policy, ctx.signal);
    return {
      ...result,
      deviceId: host.deviceId,
      deviceName: host.deviceName,
    };
  });

  host.registerMethod<
    {
      input?: CreatePreviewSessionInput;
      ownerId?: string;
      leaseId?: string;
      extraBlockedPorts?: number[];
    },
    PreviewSessionSummary & { evictedSessionIds?: string[]; maxSessions?: number }
  >('session.create', async (params) => {
    const leaseId =
      typeof params?.leaseId === 'string' && params.leaseId ? params.leaseId : undefined;
    if (leaseId && !leasedSessions.has(leaseId)) {
      throw new PierError('preview_lease_closed', '预览租约已失效，请重新打开预览。', 409);
    }
    const policy = securityPolicyForNode(params?.extraBlockedPorts);
    const evictedIds: string[] = [];
    const previousCollector = pendingEvictedIds;
    pendingEvictedIds = evictedIds;
    let summary: PreviewSessionSummary;
    try {
      summary = await engine.createSession(params?.input ?? {}, policy, params?.ownerId);
    } finally {
      pendingEvictedIds = previousCollector;
    }
    if (leaseId) {
      const leaseSet = leasedSessions.get(leaseId);
      if (!leaseSet) {
        // Lease dropped while Chromium was launching — clean up immediately with 0 leaks!
        await engine.closeSession(summary.id).catch(() => {});
        throw new PierError('preview_lease_closed', '连接已中断，已自动清理远端预览会话。', 503);
      }
      leaseSet.add(summary.id);
    }
    return {
      ...attachDeviceToSummary(summary, host.deviceId, host.deviceName),
      ...(evictedIds.length > 0 ? { evictedSessionIds: evictedIds } : {}),
      maxSessions: effectiveMaxSessions,
    };
  });

  host.registerMethod<
    undefined,
    { sessions: Array<{ summary: PreviewSessionSummary; ownerId?: string }> }
  >('session.list', () => ({
    sessions: engine.listSessions().map((entry) => ({
      summary: attachDeviceToSummary(entry.summary, host.deviceId, host.deviceName),
      ownerId: entry.ownerId,
    })),
  }));

  host.registerMethod<{ sessionId: string }, { summary: PreviewSessionSummary; ownerId?: string }>(
    'session.get',
    (params) => {
      const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
      const meta = engine.getSessionMeta(id);
      if (!meta) {
        throw new PierError('preview_session_not_found', `未找到预览会话：${id}`, 404);
      }
      return {
        summary: attachDeviceToSummary(meta.summary, host.deviceId, host.deviceName),
        ownerId: meta.ownerId,
      };
    },
  );

  host.registerMethod<{ sessionId: string; imageType?: 'jpeg' | 'png' }, PreviewFrameResponse>(
    'session.frame',
    async (params) => {
      const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
      const { frame } = await engine.captureFrame(id, {
        imageType: params?.imageType === 'png' ? 'png' : 'jpeg',
      });
      return attachDeviceToFrame(frame, host.deviceId, host.deviceName);
    },
  );

  host.registerMethod<
    {
      sessionId: string;
      input: PreviewInteractInput;
      extraBlockedPorts?: number[];
    },
    PreviewFrameResponse
  >('session.interact', async (params) => {
    const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
    const policy = securityPolicyForNode(params?.extraBlockedPorts);
    const frame = await engine.interact(id, params.input, policy);
    return attachDeviceToFrame(frame, host.deviceId, host.deviceName);
  });

  host.registerMethod<{ sessionId: string; fullPage?: boolean }, PreviewSnapshotResponse>(
    'session.snapshot',
    async (params) => {
      const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
      const snapshot = await engine.captureSnapshot(id, {
        fullPage: params?.fullPage === true,
      });
      return attachDeviceToSnapshot(snapshot, host.deviceId, host.deviceName);
    },
  );

  host.registerMethod<{ sessionId: string; x: number; y: number }, PreviewPickedElement>(
    'session.inspect',
    async (params) => {
      const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
      const picked = await engine.inspectElement(id, {
        x: Number(params?.x),
        y: Number(params?.y),
      });
      return attachDeviceToPickedElement(picked, host.deviceId, host.deviceName);
    },
  );

  host.registerMethod<
    { sessionId: string },
    { deleted: boolean; sessionId: string; activeSessions: number }
  >('session.close', async (params) => {
    const id = typeof params?.sessionId === 'string' ? params.sessionId : '';
    removeSessionFromLeases(id);
    const deleted = await engine.closeSession(id);
    return {
      deleted,
      sessionId: id,
      activeSessions: engine.activeSessionCount,
    };
  });

  // Stream handler 1: Lightweight lifecycle lease stream for instant disconnect cleanup.
  host.registerStreamHandler('lease', (stream, ctx) => {
    const leaseId = typeof ctx.params.leaseId === 'string' ? ctx.params.leaseId.trim() : '';
    if (!leaseId || leaseId.length > 128) {
      stream.sendControl({
        type: 'error',
        payload: { code: 'invalid_request', status: 400, message: 'leaseId 不能为空。' },
      });
      stream.close(4000, 'invalid leaseId');
      return;
    }
    if (!leasedSessions.has(leaseId)) {
      leasedSessions.set(leaseId, new Set());
    }
    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      void releaseLease(leaseId);
    };
    stream.onControl((msg) => {
      if (msg.type === 'close-all') {
        cleanup();
      }
    });
    stream.onClose(cleanup);
    ctx.signal.addEventListener('abort', cleanup, { once: true });
    if (!stream.closed && !ctx.signal.aborted) {
      stream.sendControl({
        type: 'lease-ready',
        payload: { leaseId, deviceId: host.deviceId, deviceName: host.deviceName },
      });
    }
  });

  // Stream handler 2: Binary-chunked duplex frame/snapshot tunnel over `openDeviceStream`.
  host.registerStreamHandler('frames', (stream, ctx) => {
    const sessionId = typeof ctx.params.sessionId === 'string' ? ctx.params.sessionId.trim() : '';
    if (!sessionId) {
      stream.sendControl({
        type: 'error',
        payload: { code: 'invalid_request', status: 400, message: 'sessionId 不能为空。' },
      });
      stream.close(4000, 'missing sessionId');
      return;
    }
    const rawInterval =
      typeof ctx.params.intervalMs === 'number' && Number.isFinite(ctx.params.intervalMs)
        ? Math.floor(ctx.params.intervalMs)
        : 900;
    let intervalMs = rawInterval === 0 ? 0 : Math.max(250, Math.min(10_000, rawInterval));
    let imageType: 'jpeg' | 'png' = ctx.params.imageType === 'png' ? 'png' : 'jpeg';
    const closeSessionOnClose = ctx.params.closeSessionOnClose === true;

    let closed = false;
    let paused = false;
    let capturing = false;
    let pendingForcedCapture = false;
    let seq = 0;
    let timer: ReturnType<typeof setInterval> | null = null;

    const stopTimer = () => {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
    };

    const dispose = () => {
      if (closed) return;
      closed = true;
      stopTimer();
      if (closeSessionOnClose) {
        removeSessionFromLeases(sessionId);
        void engine.closeSession(sessionId).catch(() => {});
      }
    };

    const pushFrame = async (forced: boolean, overrideType?: 'jpeg' | 'png') => {
      if (closed || stream.closed || ctx.signal.aborted) return;
      if (!forced && (paused || stream.backpressured)) return;
      if (capturing) {
        if (forced) pendingForcedCapture = true;
        return;
      }
      capturing = true;
      try {
        const useType = overrideType ?? imageType;
        const { frame, buffer } = await engine.captureFrame(sessionId, { imageType: useType });
        if (closed || stream.closed || ctx.signal.aborted) return;
        seq += 1;

        let payloadBytes: Uint8Array | null = null;
        let encoding: PreviewFrameStreamMeta['encoding'] = 'none';
        if (frame.mode === 'headless' && buffer) {
          payloadBytes = new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);
          encoding = 'binary';
        } else if (frame.mode === 'sandbox' && frame.sandbox?.html !== undefined) {
          payloadBytes = Buffer.from(frame.sandbox.html, 'utf8');
          encoding = 'utf8';
        }

        const byteLength = payloadBytes?.byteLength ?? 0;
        const chunkCount =
          byteLength > 0 ? Math.ceil(byteLength / previewLimits.streamChunkBytes) : 0;

        const meta: PreviewFrameStreamMeta = {
          seq,
          sessionId: frame.sessionId,
          deviceId: host.deviceId,
          deviceName: host.deviceName,
          mode: frame.mode,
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
          capturedAt: frame.capturedAt,
          ...(frame.mimeType ? { mimeType: frame.mimeType } : {}),
          ...(frame.fallbackReason ? { fallbackReason: frame.fallbackReason } : {}),
          ...(frame.sandbox
            ? {
                sandboxMeta: {
                  status: frame.sandbox.status,
                  contentType: frame.sandbox.contentType,
                  truncated: frame.sandbox.truncated,
                  ...(frame.sandbox.reason ? { reason: frame.sandbox.reason } : {}),
                },
              }
            : {}),
          encoding,
          byteLength,
          chunkCount,
        };

        const ctrlOk = stream.sendControl({
          type: 'frame-start',
          payload: meta as unknown as Record<string, unknown>,
        });
        if (!ctrlOk) {
          try {
            await stream.waitForDrain(ctx.signal);
          } catch {
            return;
          }
        }
        if (payloadBytes && payloadBytes.byteLength > 0) {
          const sent = await sendChunkedPayload(stream, payloadBytes, ctx.signal);
          if (!sent) return;
        }
      } catch (err) {
        if (!closed && !stream.closed) {
          const code = err instanceof PierError ? err.code : 'preview_frame_error';
          const status = err instanceof PierError ? err.status : 500;
          const message = err instanceof Error ? err.message : String(err);
          try {
            stream.sendControl({
              type: code === 'preview_session_not_found' ? 'session-closed' : 'error',
              payload: { sessionId, code, status, message },
            });
          } catch {
            /* stream already closed */
          }
          if (code === 'preview_session_not_found') {
            stream.close(1000, 'session closed');
          }
        }
      } finally {
        capturing = false;
        if (pendingForcedCapture && !closed && !stream.closed) {
          pendingForcedCapture = false;
          void pushFrame(true);
        }
      }
    };

    const startTimer = () => {
      stopTimer();
      if (intervalMs > 0 && !closed) {
        timer = setInterval(() => {
          void pushFrame(false);
        }, intervalMs);
        timer.unref();
      }
    };

    stream.onControl((msg) => {
      if (closed) return;
      if (msg.type === 'capture') {
        const reqType =
          msg.payload?.imageType === 'png'
            ? 'png'
            : msg.payload?.imageType === 'jpeg'
              ? 'jpeg'
              : undefined;
        void pushFrame(true, reqType);
      } else if (msg.type === 'pause') {
        paused = true;
      } else if (msg.type === 'resume') {
        paused = false;
        void pushFrame(true);
      } else if (msg.type === 'set-interval') {
        const next =
          typeof msg.payload?.intervalMs === 'number' && Number.isFinite(msg.payload.intervalMs)
            ? Math.floor(msg.payload.intervalMs)
            : intervalMs;
        intervalMs = next === 0 ? 0 : Math.max(250, Math.min(10_000, next));
        startTimer();
      } else if (msg.type === 'set-image-type') {
        if (msg.payload?.imageType === 'png' || msg.payload?.imageType === 'jpeg') {
          imageType = msg.payload.imageType;
        }
      }
    });

    stream.onClose(dispose);
    ctx.signal.addEventListener('abort', dispose, { once: true });

    if (!engine.getSessionMeta(sessionId)) {
      stream.sendControl({
        type: 'session-closed',
        payload: { sessionId, code: 'preview_session_not_found', status: 404 },
      });
      stream.close(1000, 'session not found');
      return;
    }

    startTimer();
    void pushFrame(true);
  });

  return {
    async close() {
      leasedSessions.clear();
      await engine.close();
    },
  };
}
