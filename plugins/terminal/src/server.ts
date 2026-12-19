import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { StringDecoder } from 'node:string_decoder';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type {
  PierDeviceStream,
  PierPluginDeviceInfo,
  PierPluginServerHost,
  PierPluginWebSocketConnection,
  PluginWebSocketHandle,
} from '@ai-pier/core/plugin';
import {
  clampCols,
  clampRows,
  TERMINAL_STREAM_TYPE,
  TERMINAL_WS_PATH,
  terminalLimits,
  type CreateTerminalInput,
  type CreateTerminalResponse,
  type NodeCreatePtyParams,
  type TerminalChunkEvent,
  type TerminalDeviceInfo,
  type TerminalExitEvent,
  type TerminalPluginOptions,
  type TerminalReadyEvent,
  type TerminalResizeEvent,
  type TerminalSessionInfo,
  type TerminalShellsResponse,
  type TerminalSignal,
  type TerminalStreamTokenResponse,
  type TerminalWsTicketResponse,
} from './model.ts';

interface WsSocketLike {
  readonly readyState: number;
  readonly bufferedAmount: number;
  send(
    data: string | Buffer | Uint8Array,
    options?: { binary?: boolean },
    cb?: (err?: Error) => void,
  ): void;
  on(event: 'message', listener: (data: unknown, isBinary: boolean) => void): unknown;
}

interface StreamTokenRecord {
  tokenHash: Buffer;
  termId: string;
  ownerId: string;
  expiresAt: number;
}

interface TrackedTerminal extends TerminalSessionInfo {
  deviceId: string;
  deviceName: string;
  requestedCwd?: string;
}

interface ActiveSseBridge {
  termId: string;
  close(): void;
}

const WS_OPEN = 1;
const WS_BACKPRESSURE_HIGH = 512 * 1024;
const WS_BACKPRESSURE_LOW = 128 * 1024;

const termIdParamSchema = {
  type: 'object',
  required: ['termId'],
  properties: {
    termId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._-]+$' },
  },
};

function hashToken(raw: string): Buffer {
  return createHash('sha256').update(raw).digest();
}

function resolveNumericOption(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(`Invalid terminal plugin option: ${name}`);
  }
  return Math.floor(value);
}

function formatSseFrame(event: string, payload: unknown, id?: string): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(payload)}`);
  return lines.join('\n') + '\n\n';
}

function toBuffer(raw: unknown): Buffer {
  if (Buffer.isBuffer(raw)) return raw;
  if (raw instanceof Uint8Array) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (Array.isArray(raw)) {
    return Buffer.concat(raw.map((part) => toBuffer(part)));
  }
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  return Buffer.alloc(0);
}

function isValidSignal(value: unknown): value is TerminalSignal {
  return value === 'SIGINT' || value === 'SIGTERM' || value === 'SIGKILL';
}

function mapDeviceInfo(device: PierPluginDeviceInfo): TerminalDeviceInfo {
  const termPlugin = device.plugins.find((plugin) => plugin.id === 'terminal');
  const methods = termPlugin?.methods ?? [];
  const streams = termPlugin?.streams ?? [];
  return {
    id: device.id,
    name: device.name,
    role: device.role,
    local: device.local,
    online: device.online,
    ...(device.platform && { platform: device.platform }),
    hasTerminalPlugin: Boolean(
      termPlugin &&
      streams.includes(TERMINAL_STREAM_TYPE) &&
      methods.includes('createPty') &&
      methods.includes('closePty'),
    ),
    methods,
    streams,
  };
}

/**
 * Hub-side coordinator for @ai-pier/plugin-terminal.
 * Routes all PTY control RPCs and duplex binary streams isomorphically through
 * `host.callDevicePlugin()` and `host.openDeviceStream()` for both local Hub and remote DeviceNodes.
 */
export interface TerminalSseRequestLike {
  raw: { once(event: 'close', listener: () => void): unknown };
}

export interface TerminalSseReplyLike {
  getHeaders(): Record<string, string | string[] | number | undefined>;
  hijack(): unknown;
  raw: unknown;
}

export class TerminalManager {
  private readonly host: PierPluginServerHost;
  private readonly streamTokenTtlMs: number;
  private readonly sessions = new Map<string, TrackedTerminal>();
  private readonly streamTokens = new Map<string, StreamTokenRecord>();
  private readonly sseBridges = new Set<ActiveSseBridge>();
  private readonly activeDeviceStreams = new Set<PierDeviceStream>();
  private localDeviceCache?: { id: string; name: string };
  private wsHandle?: PluginWebSocketHandle;
  private closed = false;

  constructor(host: PierPluginServerHost, options: TerminalPluginOptions = {}) {
    this.host = host;
    const hostOpts = host.options;
    this.streamTokenTtlMs = resolveNumericOption(
      options.streamTokenTtlMs ?? hostOpts.streamTokenTtlMs,
      terminalLimits.defaultStreamTokenTtlMs,
      5_000,
      24 * 60 * 60 * 1000,
      'streamTokenTtlMs',
    );
  }

  bindWebSocketHandle(handle: PluginWebSocketHandle) {
    this.wsHandle = handle;
  }

  async resolveLocalDevice(): Promise<{ id: string; name: string }> {
    if (this.localDeviceCache) return this.localDeviceCache;
    const devices = await this.host.listDevices();
    const local = devices.find((d) => d.local);
    if (!local) {
      throw new PierError('device_not_found', '未找到本机设备节点。', 500);
    }
    this.localDeviceCache = { id: local.id, name: local.name };
    return this.localDeviceCache;
  }

  async isLocalDevice(deviceId: string): Promise<boolean> {
    const local = await this.resolveLocalDevice();
    return deviceId === local.id;
  }

  async callNode<TResult>(
    deviceId: string,
    method: string,
    params: unknown,
    request?: unknown,
    timeoutMs?: number,
  ): Promise<TResult> {
    // Always forward the HTTP/SSE request, including for the local device:
    // the daemon's assertPluginDeviceAccess must evaluate the same device ACL
    // on every channel. Internal callers without a request skip the ACL only
    // when they have no principal to check.
    return this.host.callDevicePlugin<TResult>(deviceId, 'terminal', method, params, {
      ...(request !== undefined ? { request } : {}),
      ...(timeoutMs !== undefined && { timeoutMs }),
    });
  }

  async openNodeStream(
    deviceId: string,
    params: Record<string, unknown>,
    options: { request?: unknown; signal?: AbortSignal } = {},
  ): Promise<PierDeviceStream> {
    const stream = await this.host.openDeviceStream(deviceId, {
      pluginId: 'terminal',
      streamType: TERMINAL_STREAM_TYPE,
      params,
      idleTimeoutMs: 0,
      ...(options.request !== undefined ? { request: options.request } : {}),
      ...(options.signal && { signal: options.signal }),
    });
    this.activeDeviceStreams.add(stream);
    stream.onClose(() => {
      this.activeDeviceStreams.delete(stream);
    });
    return stream;
  }

  async listDevices(request?: unknown): Promise<TerminalDeviceInfo[]> {
    const devices = await this.host.listDevices(request !== undefined ? { request } : undefined);
    return devices.map(mapDeviceInfo);
  }

  async listShells(deviceId?: string, request?: unknown): Promise<TerminalShellsResponse> {
    let targetDeviceId = deviceId?.trim();
    if (!targetDeviceId) {
      if (request !== undefined) {
        const principal = this.host.getRequestPrincipal(request);
        if (principal?.role === 'user') {
          const visible = await this.listDevices(request);
          const first = visible.find((d) => d.online && d.hasTerminalPlugin);
          if (first) targetDeviceId = first.id;
        }
      }
      if (!targetDeviceId) {
        targetDeviceId = (await this.resolveLocalDevice()).id;
      }
    }
    return this.callNode<TerminalShellsResponse>(targetDeviceId, 'listShells', {}, request);
  }

  get(termId: string): TrackedTerminal | undefined {
    return this.sessions.get(termId);
  }

  require(termId: string): TrackedTerminal {
    const found = this.sessions.get(termId);
    if (!found) {
      throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
    }
    return found;
  }

  toPublicInfo(term: TrackedTerminal): TerminalSessionInfo {
    const { requestedCwd: _ignored, ...rest } = term;
    return { ...rest };
  }

  track(info: TerminalSessionInfo, device: { id: string; name: string }, requestedCwd?: string) {
    const record: TrackedTerminal = {
      ...info,
      deviceId: info.deviceId ?? device.id,
      deviceName: info.deviceName ?? device.name,
      ...(requestedCwd && { requestedCwd }),
    };
    this.sessions.set(record.id, record);
    return record;
  }

  updateFromNode(termId: string, patch: Partial<TerminalSessionInfo>) {
    const existing = this.sessions.get(termId);
    if (!existing) return;
    Object.assign(existing, patch);
  }

  forget(termId: string, options: { silent?: boolean } = {}): TrackedTerminal | undefined {
    const existing = this.sessions.get(termId);
    if (!existing) return undefined;
    this.sessions.delete(termId);
    this.revokeTokensForTerminal(termId);
    for (const bridge of [...this.sseBridges]) {
      if (bridge.termId === termId) bridge.close();
    }
    if (!options.silent) {
      this.emitEventSafe({
        type: 'session.closed',
        resourceId: existing.id,
        ...(existing.sessionId && { sessionId: existing.sessionId }),
        ownerId: existing.ownerId,
      });
    }
    return existing;
  }

  findReusable(opts: {
    ownerId: string;
    deviceId: string;
    sessionId?: string;
    cwd?: string;
  }): TrackedTerminal | undefined {
    for (const term of this.sessions.values()) {
      if (term.status !== 'running') continue;
      if (term.ownerId !== opts.ownerId) continue;
      if (term.deviceId !== opts.deviceId) continue;
      const cwdMatches = !opts.cwd || term.cwd === opts.cwd || term.requestedCwd === opts.cwd;
      if (opts.sessionId) {
        if (term.sessionId === opts.sessionId && cwdMatches) return term;
      } else if (!term.sessionId && cwdMatches) {
        return term;
      }
    }
    return undefined;
  }

  async reconcileSessions(): Promise<TrackedTerminal[]> {
    if (!this.sessions.size) return [];
    const devices = await this.host.listDevices();
    const onlineById = new Map(devices.map((d) => [d.id, d.online]));
    const devicesToProbe = new Set<string>();

    for (const [termId, term] of [...this.sessions.entries()]) {
      if (!onlineById.get(term.deviceId)) {
        this.forget(termId);
      } else {
        devicesToProbe.add(term.deviceId);
      }
    }

    await Promise.all(
      [...devicesToProbe].map(async (deviceId) => {
        try {
          const res = await this.host.callDevicePlugin<{ terminals: TerminalSessionInfo[] }>(
            deviceId,
            'terminal',
            'listPtys',
            { includeExited: true },
            { timeoutMs: 5_000 },
          );
          const liveById = new Map(res.terminals.map((t) => [t.id, t]));
          for (const [termId, tracked] of [...this.sessions.entries()]) {
            if (tracked.deviceId !== deviceId) continue;
            const live = liveById.get(termId);
            if (!live) {
              this.forget(termId);
            } else {
              this.updateFromNode(termId, live);
            }
          }
        } catch {
          // If the device went offline mid-probe, drop stale entries for that device.
          const refreshed = await this.host.listDevices().catch(() => []);
          const stillOnline = refreshed.find((d) => d.id === deviceId)?.online === true;
          if (!stillOnline) {
            for (const [termId, tracked] of [...this.sessions.entries()]) {
              if (tracked.deviceId === deviceId) this.forget(termId);
            }
          }
        }
      }),
    );

    return [...this.sessions.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async refreshOne(term: TrackedTerminal): Promise<TrackedTerminal> {
    try {
      const res = await this.host.callDevicePlugin<{ terminal: TerminalSessionInfo }>(
        term.deviceId,
        'terminal',
        'getPty',
        { termId: term.id },
        { timeoutMs: 5_000 },
      );
      this.updateFromNode(term.id, res.terminal);
      return this.sessions.get(term.id) ?? term;
    } catch (err) {
      if (err instanceof PierError && (err.status === 404 || err.code === 'device_offline')) {
        this.forget(term.id);
        throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
      }
      throw err;
    }
  }

  issueStreamToken(term: TrackedTerminal): TerminalStreamTokenResponse {
    const raw = randomBytes(32).toString('base64url');
    const key = createHash('sha256').update(raw).digest('hex');
    const expiresAt = Date.now() + this.streamTokenTtlMs;
    this.streamTokens.set(key, {
      tokenHash: hashToken(raw),
      termId: term.id,
      ownerId: term.ownerId,
      expiresAt,
    });
    return {
      termId: term.id,
      streamToken: raw,
      streamExpiresAt: new Date(expiresAt).toISOString(),
    };
  }

  verifyStreamToken(rawToken: string, termId: string): StreamTokenRecord | undefined {
    if (!rawToken || !termId) return undefined;
    const digest = hashToken(rawToken);
    const key = digest.toString('hex');
    const record = this.streamTokens.get(key);
    if (!record) return undefined;
    if (record.expiresAt <= Date.now()) {
      this.streamTokens.delete(key);
      return undefined;
    }
    if (
      record.tokenHash.length !== digest.length ||
      !timingSafeEqual(record.tokenHash, digest) ||
      record.termId !== termId
    ) {
      return undefined;
    }
    const term = this.sessions.get(termId);
    if (!term || term.ownerId !== record.ownerId) {
      this.streamTokens.delete(key);
      return undefined;
    }
    return record;
  }

  private revokeTokensForTerminal(termId: string) {
    for (const [key, record] of this.streamTokens) {
      if (record.termId === termId) this.streamTokens.delete(key);
    }
  }

  issueWsTicket(req: unknown, term: TrackedTerminal): TerminalWsTicketResponse {
    const issued = this.host.issueStreamTicket({
      request: req,
      deviceId: term.deviceId,
      resource: {
        type: 'terminal',
        id: term.id,
        ownerId: term.ownerId,
      },
      metadata: {
        termId: term.id,
        deviceId: term.deviceId,
        ownerId: term.ownerId,
        closeOnDisconnect: true,
      },
      ttlMs: terminalLimits.defaultWsTicketTtlMs,
    });
    return {
      termId: term.id,
      deviceId: term.deviceId,
      ticket: issued.ticket,
      expiresAt: issued.expiresAt,
      ttlMs: issued.ttlMs,
      wsPath: TERMINAL_WS_PATH,
    };
  }

  async attachSseStream(
    term: TrackedTerminal,
    req: TerminalSseRequestLike,
    reply: TerminalSseReplyLike,
    afterSeq: number,
  ): Promise<void> {
    const abort = new AbortController();
    const deviceStream = await this.openNodeStream(
      term.deviceId,
      {
        termId: term.id,
        afterSeq,
        replay: true,
        closeOnDisconnect: false,
      },
      { request: req, signal: abort.signal },
    );

    const existingHeaders = reply.getHeaders();
    const outHeaders: Record<string, string | string[] | number> = {};
    for (const [k, v] of Object.entries(existingHeaders)) {
      if (v !== undefined) outHeaders[k] = v;
    }
    outHeaders['content-type'] = 'text/event-stream; charset=utf-8';
    outHeaders['cache-control'] = 'no-store';
    outHeaders['connection'] = 'keep-alive';
    outHeaders['x-accel-buffering'] = 'no';

    reply.hijack();
    const res = reply.raw as ServerResponse;
    res.writeHead(200, outHeaders);
    res.flushHeaders?.();

    const decoder = new StringDecoder('utf8');
    let closed = false;
    let seq = afterSeq;

    const sendFrame = (event: string, payload: unknown, id?: string) => {
      if (closed || res.writableEnded || res.destroyed) return;
      try {
        res.write(formatSseFrame(event, payload, id));
      } catch {
        closeBridge();
      }
    };

    const heartbeat = setInterval(() => {
      if (closed || res.writableEnded || res.destroyed) {
        closeBridge();
        return;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        closeBridge();
      }
    }, 20_000);
    heartbeat.unref();

    const bridge: ActiveSseBridge = {
      termId: term.id,
      close: () => closeBridge(),
    };

    const closeBridge = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      this.sseBridges.delete(bridge);
      abort.abort();
      if (!deviceStream.closed) deviceStream.close(1000, 'sse closed');
      const trailing = decoder.end();
      if (trailing && !res.writableEnded && !res.destroyed) {
        try {
          const item: TerminalChunkEvent = {
            seq: ++seq,
            data: trailing,
            ts: new Date().toISOString(),
          };
          res.write(formatSseFrame('data', item, String(item.seq)));
        } catch {
          /* ignore */
        }
      }
      if (!res.writableEnded && !res.destroyed) {
        try {
          res.end();
        } catch {
          /* ignore */
        }
      }
    };

    this.sseBridges.add(bridge);

    deviceStream.onControl((msg) => {
      if (closed) return;
      if (msg.type === 'ready' && msg.payload) {
        const ready = msg.payload as unknown as TerminalReadyEvent;
        this.updateFromNode(term.id, {
          status: ready.status,
          cols: ready.cols,
          rows: ready.rows,
          exitCode: ready.exitCode,
          signal: ready.signal,
        });
        sendFrame('ready', ready, String(ready.seq));
      } else if (msg.type === 'resize' && msg.payload) {
        const size = msg.payload as unknown as TerminalResizeEvent;
        this.updateFromNode(term.id, { cols: size.cols, rows: size.rows });
        sendFrame('resize', size);
      } else if (msg.type === 'exit' && msg.payload) {
        const exited = msg.payload as unknown as TerminalExitEvent;
        this.updateFromNode(term.id, {
          status: 'exited',
          exitCode: exited.exitCode,
          signal: exited.signal,
          exitedAt: exited.exitedAt,
        });
        this.emitEventSafe({
          type: 'session.exited',
          resourceId: term.id,
          ...(term.sessionId && { sessionId: term.sessionId }),
          ownerId: term.ownerId,
          payload: { exitCode: exited.exitCode, signal: exited.signal },
        });
        sendFrame('exit', exited);
        closeBridge();
      } else if (msg.type === 'error') {
        closeBridge();
      }
    });

    deviceStream.onData((chunk) => {
      if (closed) return;
      const text = typeof chunk === 'string' ? chunk : decoder.write(Buffer.from(chunk));
      if (!text) return;
      const item: TerminalChunkEvent = {
        seq: ++seq,
        data: text,
        ts: new Date().toISOString(),
      };
      sendFrame('data', item, String(item.seq));
    });

    deviceStream.onClose(() => closeBridge());
    req.raw.once('close', () => closeBridge());
    res.once('close', () => closeBridge());
    res.once('error', () => closeBridge());
  }

  async handleWebSocket(conn: PierPluginWebSocketConnection): Promise<void> {
    const meta = conn.ticket?.metadata;
    const termId = typeof meta?.termId === 'string' ? meta.termId : '';
    const record = termId ? this.sessions.get(termId) : undefined;
    if (!record) {
      conn.close(4004, 'terminal not found');
      return;
    }

    const targetDeviceId = conn.deviceId || record.deviceId;
    const closeOnDisconnect = meta?.closeOnDisconnect !== false;
    const sock = conn.socket as WsSocketLike;

    let stream: PierDeviceStream | undefined;
    let cleaned = false;
    let inboundPaused = false;

    const sendJson = (payload: Record<string, unknown>) => {
      if (cleaned || sock.readyState !== WS_OPEN) return;
      try {
        sock.send(JSON.stringify(payload), { binary: false });
      } catch {
        conn.close(1011, 'ws write error');
      }
    };

    const cleanup = (fromClientOrRevoke: boolean) => {
      if (cleaned) return;
      cleaned = true;
      if (stream && !stream.closed) {
        stream.close(1000, fromClientOrRevoke ? 'client ws closed' : 'device stream closed');
      }
      if (closeOnDisconnect) {
        this.forget(record.id);
        // If stream never finished opening before WS closed, still ensure PTY is reaped.
        if (!stream) {
          void this.host
            .callDevicePlugin(targetDeviceId, 'terminal', 'closePty', { termId: record.id })
            .catch(() => {
              /* ignore if device offline or already closed */
            });
        }
      }
    };

    conn.onClose(() => {
      cleanup(true);
    });

    try {
      stream = await this.openNodeStream(
        targetDeviceId,
        {
          termId: record.id,
          afterSeq: 0,
          replay: true,
          closeOnDisconnect,
        },
        {
          request: conn.request,
          signal: conn.signal,
        },
      );
    } catch (err) {
      const code = err instanceof PierError ? err.code : 'stream_open_failed';
      const message = err instanceof Error ? err.message : '无法建立终端数据流隧道。';
      sendJson({ type: 'error', code, message });
      cleanup(false);
      conn.close(4002, code);
      return;
    }

    if (cleaned || conn.signal.aborted) {
      cleanup(true);
      return;
    }

    stream.onData((data) => {
      if (cleaned || sock.readyState !== WS_OPEN) return;
      const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
      if (!buf.byteLength) return;
      if (sock.bufferedAmount >= WS_BACKPRESSURE_HIGH && !inboundPaused) {
        inboundPaused = true;
        stream?.pause();
      }
      try {
        sock.send(buf, { binary: true }, () => {
          if (inboundPaused && sock.bufferedAmount <= WS_BACKPRESSURE_LOW) {
            inboundPaused = false;
            stream?.resume();
          }
        });
      } catch {
        conn.close(1011, 'ws write error');
      }
    });

    stream.onControl((msg) => {
      if (cleaned) return;
      if (msg.type === 'ready' && msg.payload) {
        this.updateFromNode(record.id, {
          status: msg.payload.status as 'running' | 'exited',
          cols: Number(msg.payload.cols ?? record.cols),
          rows: Number(msg.payload.rows ?? record.rows),
          exitCode: (msg.payload.exitCode as number | null | undefined) ?? null,
          signal: (msg.payload.signal as string | null | undefined) ?? null,
        });
      } else if (msg.type === 'resize' && msg.payload) {
        this.updateFromNode(record.id, {
          cols: Number(msg.payload.cols ?? record.cols),
          rows: Number(msg.payload.rows ?? record.rows),
        });
      } else if (msg.type === 'exit' && msg.payload) {
        const exited = msg.payload as unknown as TerminalExitEvent;
        this.updateFromNode(record.id, {
          status: 'exited',
          exitCode: exited.exitCode,
          signal: exited.signal,
          exitedAt: exited.exitedAt,
        });
        this.emitEventSafe({
          type: 'session.exited',
          resourceId: record.id,
          ...(record.sessionId && { sessionId: record.sessionId }),
          ownerId: record.ownerId,
          payload: { exitCode: exited.exitCode, signal: exited.signal },
        });
      }
      sendJson({ type: msg.type, ...(msg.payload ?? {}) });
    });

    stream.onClose((info) => {
      cleanup(false);
      conn.close(info.code || 1000, info.reason || 'stream closed');
    });

    sock.on('message', (raw, isBinary) => {
      if (cleaned || !stream || stream.closed) return;
      if (isBinary) {
        const buf = toBuffer(raw);
        if (!buf.byteLength || buf.byteLength > terminalLimits.maxInputBytes) return;
        try {
          stream.send(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
        } catch {
          conn.close(1011, 'stream backpressure overflow');
        }
        return;
      }

      const text = typeof raw === 'string' ? raw : toBuffer(raw).toString('utf8');
      if (!text) return;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || typeof parsed.type !== 'string') return;

      if (parsed.type === 'input' && typeof parsed.data === 'string' && parsed.data.length > 0) {
        const buf = Buffer.from(parsed.data, 'utf8');
        if (buf.byteLength <= terminalLimits.maxInputBytes) {
          try {
            stream.send(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
          } catch {
            conn.close(1011, 'stream backpressure overflow');
          }
        }
      } else if (
        parsed.type === 'resize' &&
        typeof parsed.cols === 'number' &&
        typeof parsed.rows === 'number'
      ) {
        const cols = clampCols(parsed.cols);
        const rows = clampRows(parsed.rows);
        this.updateFromNode(record.id, { cols, rows });
        stream.sendControl({ type: 'resize', payload: { cols, rows } });
      } else if (parsed.type === 'signal' && isValidSignal(parsed.signal)) {
        stream.sendControl({ type: 'signal', payload: { signal: parsed.signal } });
      } else if (parsed.type === 'ping') {
        const ts = typeof parsed.ts === 'number' ? parsed.ts : Date.now();
        stream.sendControl({ type: 'ping', payload: { ts } });
      } else if (parsed.type === 'close') {
        stream.sendControl({ type: 'close' });
        cleanup(true);
        conn.close(1000, 'terminal closed');
      }
    });
  }

  async closeTerminal(
    termId: string,
    options: { request?: unknown; silent?: boolean } = {},
  ): Promise<boolean> {
    const existing = this.sessions.get(termId);
    if (!existing) return false;
    this.wsHandle?.revoke((info) => info.metadata?.termId === termId, 'terminal closed');
    this.forget(termId, { silent: options.silent });
    try {
      await this.callNode(existing.deviceId, 'closePty', { termId }, options.request, 5_000);
    } catch {
      /* ignore if device already offline or PTY already closed */
    }
    return true;
  }

  emitEventSafe(event: Parameters<PierPluginServerHost['emitPluginEvent']>[0]) {
    if (this.closed) return;
    try {
      this.host.emitPluginEvent(event);
    } catch {
      /* Ignore plugin event writes once the host server is shutting down. */
    }
  }

  async closeAll(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.wsHandle?.revoke(undefined, 'server stopping');
    for (const bridge of [...this.sseBridges]) {
      bridge.close();
    }
    this.sseBridges.clear();
    for (const stream of [...this.activeDeviceStreams]) {
      stream.close(1001, 'server stopping');
    }
    this.activeDeviceStreams.clear();
    this.streamTokens.clear();
    const entries = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(
      entries.map((entry) =>
        this.host
          .callDevicePlugin(
            entry.deviceId,
            'terminal',
            'closePty',
            { termId: entry.id },
            { timeoutMs: 3_000 },
          )
          .catch(() => {
            /* ignore teardown errors during server shutdown */
          }),
      ),
    );
  }
}

export function registerTerminalServer(
  host: PierPluginServerHost,
  options: TerminalPluginOptions = {},
): { close(): Promise<void> } {
  const manager = new TerminalManager(host, options);
  const streamGrants = new WeakMap<object, StreamTokenRecord>();

  async function assertTerminalAccess(req: FastifyRequest, term: TrackedTerminal): Promise<void> {
    const principal = host.getRequestPrincipal(req);
    if (!principal) {
      throw new PierError('terminal_access_denied', '无权访问此终端会话。', 403);
    }
    const allowed = await host.authorizeResource(req, 'manage', {
      type: 'terminal',
      id: term.id,
      ownerId: term.ownerId,
    });
    if (!allowed) {
      throw new PierError('terminal_access_denied', '无权访问或操作此终端会话。', 403);
    }
  }

  const wsHandle = host.registerWebSocket('/ws', (conn) => manager.handleWebSocket(conn), {
    allowUserPrincipals: true,
    requireTicket: true,
    resourceAction: 'manage',
    async authorize(ctx) {
      const meta = ctx.ticket?.metadata;
      const termId = typeof meta?.termId === 'string' ? meta.termId : '';
      if (!termId) return false;
      const record = manager.get(termId);
      if (!record) return false;
      if (ctx.ticket?.deviceId && record.deviceId !== ctx.ticket.deviceId) {
        return false;
      }
      if (ctx.principal.role === 'admin') return true;
      return ctx.authorizeResource('manage', {
        type: 'terminal',
        id: record.id,
        ownerId: record.ownerId,
      });
    },
  });
  manager.bindWebSocketHandle(wsHandle);

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      // Ensure open SSE/WS streams & PTY child processes are closed before Fastify waits on active sockets.
      api.addHook('preClose', async () => {
        await manager.closeAll();
      });

      api.get('/plugins/terminal/devices', async (req) => {
        const principal = host.getRequestPrincipal(req);
        if (!principal) {
          throw new PierError('terminal_access_denied', '无权访问设备列表。', 403);
        }
        const devices = await manager.listDevices(req);
        return { devices };
      });

      api.get<{ Querystring: { deviceId?: string } }>(
        '/plugins/terminal/shells',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 200 },
              },
            },
          },
        },
        async (req) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('terminal_access_denied', '无权查询设备 Shell 列表。', 403);
          }
          return manager.listShells(req.query.deviceId, req);
        },
      );

      api.get<{ Querystring: { deviceId?: string; sessionId?: string; includeExited?: string } }>(
        '/plugins/terminal/sessions',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 200 },
                sessionId: { type: 'string', minLength: 1, maxLength: 200 },
                includeExited: { type: 'string', enum: ['0', '1', 'true', 'false'] },
              },
            },
          },
        },
        async (req) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('terminal_access_denied', '无权访问终端列表。', 403);
          }
          const includeExited =
            req.query.includeExited === undefined ||
            req.query.includeExited === '1' ||
            req.query.includeExited === 'true';
          const reconciled = await manager.reconcileSessions();
          const visible: TerminalSessionInfo[] = [];
          for (const term of reconciled) {
            if (req.query.deviceId && term.deviceId !== req.query.deviceId) continue;
            if (req.query.sessionId && term.sessionId !== req.query.sessionId) continue;
            if (!includeExited && term.status !== 'running') continue;
            const allowed = await host.authorizeResource(req, 'manage', {
              type: 'terminal',
              id: term.id,
              ownerId: term.ownerId,
            });
            if (allowed) visible.push(manager.toPublicInfo(term));
          }
          return { terminals: visible };
        },
      );

      api.post<{ Body: CreateTerminalInput }>(
        '/plugins/terminal/sessions',
        {
          schema: {
            body: {
              type: 'object',
              additionalProperties: false,
              properties: {
                deviceId: { type: 'string', minLength: 1, maxLength: 200 },
                sessionId: { type: 'string', minLength: 1, maxLength: 200 },
                cwd: { type: 'string', minLength: 1, maxLength: 2048 },
                shell: { type: 'string', minLength: 1, maxLength: 512 },
                cols: {
                  type: 'integer',
                  minimum: terminalLimits.minCols,
                  maximum: terminalLimits.maxCols,
                },
                rows: {
                  type: 'integer',
                  minimum: terminalLimits.minRows,
                  maximum: terminalLimits.maxRows,
                },
                reuse: { type: 'boolean' },
                title: { type: 'string', minLength: 1, maxLength: terminalLimits.maxTitleChars },
                ownerId: { type: 'string', minLength: 1, maxLength: 256 },
              },
            },
          },
        },
        async (req, reply) => {
          const principal = host.getRequestPrincipal(req);
          if (!principal) {
            throw new PierError('terminal_access_denied', '无权启动终端会话。', 403);
          }
          let ownerId = req.body.ownerId?.trim();
          if (principal.role === 'user') {
            if (ownerId && ownerId !== principal.id) {
              throw new PierError('terminal_access_denied', '不能代其他用户启动终端会话。', 403);
            }
            ownerId = principal.id;
          } else {
            ownerId = ownerId || principal.id;
          }

          let targetDeviceId = req.body.deviceId?.trim();
          let targetSessionCwd: string | undefined;
          let targetTitle = req.body.title;
          if (req.body.sessionId) {
            const catalog = await host.listSessions();
            const found = catalog.sessions.find((s) => s.id === req.body.sessionId);
            if (!found) {
              throw new PierError('session_not_found', '目标会话不存在，无法绑定终端。', 404);
            }
            if (principal.role === 'user') {
              // An interactive PTY is a write/control capability, not a read
              // view: read-only session grants must never open a full shell.
              const canReplySession = await host.authorizeSession(req, 'reply', found.id);
              if (!canReplySession) {
                throw new PierError(
                  'terminal_access_denied',
                  '无权在该会话中启动可交互终端。',
                  403,
                );
              }
            }
            if (!targetDeviceId && found.device?.id) {
              targetDeviceId = found.device.id;
            }
            targetSessionCwd = found.cwd;
            if (!targetTitle && found.title) {
              targetTitle = found.title;
            }
          }

          const localDevice = await manager.resolveLocalDevice();
          if (!targetDeviceId) {
            targetDeviceId = localDevice.id;
          }

          const rawCwd = req.body.cwd?.trim() || targetSessionCwd?.trim();
          if (!rawCwd && !req.body.deviceId) {
            throw new PierError(
              'invalid_request',
              '启动终端必须提供有效的 sessionId 或 cwd 目录。',
              400,
            );
          }

          const shouldReuse = req.body.reuse ?? Boolean(req.body.sessionId);
          if (shouldReuse) {
            const existing = manager.findReusable({
              ownerId,
              deviceId: targetDeviceId,
              sessionId: req.body.sessionId,
              cwd: rawCwd,
            });
            if (existing) {
              const allowed = await host.authorizeResource(req, 'manage', {
                type: 'terminal',
                id: existing.id,
                ownerId: existing.ownerId,
              });
              if (allowed) {
                try {
                  const live = await manager.refreshOne(existing);
                  if (live.status === 'running') {
                    const token = manager.issueStreamToken(live);
                    const ws = manager.issueWsTicket(req, live);
                    const payload: CreateTerminalResponse = {
                      terminal: manager.toPublicInfo(live),
                      reused: true,
                      streamToken: token.streamToken,
                      streamExpiresAt: token.streamExpiresAt,
                      wsTicket: ws.ticket,
                      wsExpiresAt: ws.expiresAt,
                      wsPath: ws.wsPath,
                    };
                    return reply.code(200).send(payload);
                  }
                } catch {
                  /* Stale terminal already reaped on node; proceed to create a new one. */
                }
              }
            }
          }

          const termId = 'term-' + randomUUID();
          const canCreate = await host.authorizeResource(req, 'manage', {
            type: 'terminal',
            id: termId,
            ownerId,
          });
          if (!canCreate) {
            throw new PierError('terminal_access_denied', '无权启动新的终端会话。', 403);
          }

          const createParams: NodeCreatePtyParams = {
            termId,
            ownerId,
            ...(req.body.sessionId && { sessionId: req.body.sessionId }),
            ...(req.body.cwd && { cwd: req.body.cwd }),
            ...(targetSessionCwd && { sessionCwd: targetSessionCwd }),
            ...(req.body.shell && { shell: req.body.shell }),
            cols: clampCols(req.body.cols),
            rows: clampRows(req.body.rows),
            ...(targetTitle && { title: targetTitle }),
          };

          const createdInfo = await manager.callNode<TerminalSessionInfo>(
            targetDeviceId,
            'createPty',
            createParams,
            req,
          );
          const tracked = manager.track(
            createdInfo,
            { id: targetDeviceId, name: createdInfo.deviceName ?? localDevice.name },
            rawCwd,
          );

          manager.emitEventSafe({
            type: 'session.started',
            resourceId: tracked.id,
            ...(tracked.sessionId && { sessionId: tracked.sessionId }),
            ownerId: tracked.ownerId,
            payload: {
              backend: tracked.backend,
              deviceId: tracked.deviceId,
            },
          });

          const token = manager.issueStreamToken(tracked);
          const ws = manager.issueWsTicket(req, tracked);
          const payload: CreateTerminalResponse = {
            terminal: manager.toPublicInfo(tracked),
            reused: false,
            streamToken: token.streamToken,
            streamExpiresAt: token.streamExpiresAt,
            wsTicket: ws.ticket,
            wsExpiresAt: ws.expiresAt,
            wsPath: ws.wsPath,
          };
          return reply.code(201).send(payload);
        },
      );

      api.get<{ Params: { termId: string } }>(
        '/plugins/terminal/sessions/:termId',
        { schema: { params: termIdParamSchema } },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          const fresh = await manager.refreshOne(term);
          return { terminal: manager.toPublicInfo(fresh) };
        },
      );

      api.post<{ Params: { termId: string } }>(
        '/plugins/terminal/sessions/:termId/ws-ticket',
        { schema: { params: termIdParamSchema } },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          return manager.issueWsTicket(req, term);
        },
      );

      api.post<{ Params: { termId: string } }>(
        '/plugins/terminal/sessions/:termId/stream-token',
        { schema: { params: termIdParamSchema } },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          return manager.issueStreamToken(term);
        },
      );

      api.get<{ Params: { termId: string }; Querystring: { after?: string } }>(
        '/plugins/terminal/sessions/:termId/stream',
        {
          schema: {
            params: termIdParamSchema,
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
                after: { type: 'string', pattern: '^[0-9]{1,12}$' },
              },
            },
          },
        },
        async (req, reply) => {
          const term = manager.require(req.params.termId);
          const grant = streamGrants.get(req);
          if (grant) {
            if (grant.termId !== term.id || grant.ownerId !== term.ownerId) {
              throw new PierError('terminal_access_denied', '终端流令牌无效。', 403);
            }
          } else {
            await assertTerminalAccess(req, term);
          }

          const headerLast = req.headers['last-event-id'];
          const rawAfter =
            typeof headerLast === 'string' && /^[0-9]{1,12}$/.test(headerLast)
              ? headerLast
              : req.query.after;
          const afterSeq = rawAfter ? Number(rawAfter) : 0;
          await manager.attachSseStream(term, req, reply, afterSeq);
        },
      );

      api.post<{ Params: { termId: string }; Body: { data: string } }>(
        '/plugins/terminal/sessions/:termId/input',
        {
          schema: {
            params: termIdParamSchema,
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['data'],
              properties: {
                data: { type: 'string', minLength: 1, maxLength: terminalLimits.maxInputBytes },
              },
            },
          },
        },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          return manager.callNode<{ ok: true; bytes: number }>(
            term.deviceId,
            'writePty',
            { termId: term.id, data: req.body.data },
            req,
          );
        },
      );

      api.post<{ Params: { termId: string }; Body: { cols: number; rows: number } }>(
        '/plugins/terminal/sessions/:termId/resize',
        {
          schema: {
            params: termIdParamSchema,
            body: {
              type: 'object',
              additionalProperties: false,
              required: ['cols', 'rows'],
              properties: {
                cols: {
                  type: 'integer',
                  minimum: terminalLimits.minCols,
                  maximum: terminalLimits.maxCols,
                },
                rows: {
                  type: 'integer',
                  minimum: terminalLimits.minRows,
                  maximum: terminalLimits.maxRows,
                },
              },
            },
          },
        },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          const result = await manager.callNode<{ ok: true; cols: number; rows: number }>(
            term.deviceId,
            'resizePty',
            { termId: term.id, cols: req.body.cols, rows: req.body.rows },
            req,
          );
          manager.updateFromNode(term.id, { cols: result.cols, rows: result.rows });
          return result;
        },
      );

      api.delete<{ Params: { termId: string } }>(
        '/plugins/terminal/sessions/:termId',
        { schema: { params: termIdParamSchema } },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          await manager.closeTerminal(term.id, { request: req });
          return { closed: true, termId: term.id };
        },
      );
    },
    {
      allowUserPrincipals: true,
      authenticateRequest(rawReq) {
        if (!rawReq || typeof rawReq !== 'object') return false;
        const req = rawReq as {
          method?: string;
          url?: string;
          routeOptions?: { url?: string };
          headers?: Record<string, unknown>;
          params?: Record<string, unknown>;
        };
        if (
          req.method !== 'GET' ||
          req.routeOptions?.url !== '/api/plugins/terminal/sessions/:termId/stream'
        ) {
          return false;
        }
        const auth =
          typeof req.headers?.authorization === 'string' ? req.headers.authorization : '';
        if (!auth.startsWith('Bearer ')) return false;
        const rawToken = auth.slice(7).trim();
        let termId = typeof req.params?.termId === 'string' ? req.params.termId : '';
        if (!termId && typeof req.url === 'string') {
          const pathname = req.url.split('?', 1)[0];
          const match = /^\/api\/plugins\/terminal\/sessions\/([^/]+)\/stream$/.exec(pathname);
          if (match) {
            try {
              termId = decodeURIComponent(match[1]);
            } catch {
              return false;
            }
          }
        }
        if (!termId) return false;
        const verified = manager.verifyStreamToken(rawToken, termId);
        if (!verified) return false;
        streamGrants.set(rawReq, verified);
        return true;
      },
    },
  );

  return {
    close() {
      return manager.closeAll();
    },
  };
}
