import { X509Certificate } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type ServerResponse,
} from 'node:http';
import * as http2 from 'node:http2';
import { connect as netConnect } from 'node:net';
import { join } from 'node:path';
import type { Duplex } from 'node:stream';
import { PierError, type EnableLanExposureInput, type LanExposureStatus } from '@ai-pier/core';
import { closeLanCaDownload, startLanCaDownload } from './lan-ca-download.ts';
import {
  detectLanIpv4,
  ensureLanCa,
  ensureLanCertificate,
  formatLanAuthority,
  formatLanHttpsOrigin,
  hasCustomCertificatePaths,
  isRfc1918Ipv4,
  LAN_CA_DOWNLOAD_FILENAME,
  MANAGED_LEAF_RENEW_WINDOW_MS,
  normalizeLanBindHost,
  readExistingLanCaInfo,
  readExistingLanConfig,
  writeFileAtomic,
  type EnsuredLanCa,
  type EnsuredLanCertificate,
  type LanCaInfo,
  type LanTlsConfigFile,
} from './lan-tls-cert.ts';

export {
  detectLanIpv4,
  ensureLanCa,
  ensureLanCertificate,
  formatLanAuthority,
  formatLanHttpsOrigin,
  LAN_CA_DOWNLOAD_FILENAME,
  normalizeLanBindHost,
  readExistingLanCaInfo,
  type EnsuredLanCa,
  type EnsuredLanCertificate,
  type LanCaInfo,
  type LanTlsConfigFile,
};

const HEADER_CTRL_PATTERN = /[\r\n\u0000-\u001f\u007f]/;
const VALID_HTTP_METHOD_PATTERN = /^[A-Z][A-Z0-9_-]{0,15}$/;
const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'http2-settings',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

export interface LanTlsLogger {
  info?(obj: Record<string, unknown>, msg: string): void;
  warn?(obj: Record<string, unknown>, msg: string): void;
}

export interface LanTlsManagerOptions {
  stateDir: string;
  defaultPort: number;
  getTargetPort: () => number;
  log?: LanTlsLogger;
  detectIp?: () => string | undefined;
}

function sanitizeHeaderSegment(value: string): string {
  return value.replace(/[\r\n\u0000-\u001f\u007f]/g, '').trim();
}

function buildSingleForwardedFor(
  existing: string | string[] | undefined,
  remoteAddr: string | undefined,
): string | undefined {
  const parts: string[] = [];
  const rawList = Array.isArray(existing) ? existing : existing ? [existing] : [];
  for (const item of rawList) {
    for (const hop of item.split(',')) {
      const clean = sanitizeHeaderSegment(hop);
      if (clean) parts.push(clean);
    }
  }
  if (remoteAddr) {
    const cleanRemote = sanitizeHeaderSegment(remoteAddr);
    if (cleanRemote) parts.push(cleanRemote);
  }
  return parts.length > 0 ? parts.join(', ') : undefined;
}

function endToEndHeaders(headers: IncomingHttpHeaders): IncomingHttpHeaders {
  const result: IncomingHttpHeaders = Object.create(null);
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(':') && !HOP_BY_HOP_HEADERS.has(name)) result[name] = value;
  }
  for (const name of headers.connection?.split(',') ?? []) {
    delete result[name.trim().toLowerCase()];
  }
  return result;
}

function buildForwardedHeaders(
  req: IncomingMessage | http2.Http2ServerRequest,
  authoritativeHost: string,
): IncomingHttpHeaders {
  const headers = req.httpVersionMajor === 2 ? endToEndHeaders(req.headers) : { ...req.headers };
  const host = req.headers[':authority'] ?? req.headers.host;
  const cleanHost = typeof host === 'string' && !HEADER_CTRL_PATTERN.test(host) ? host.trim() : '';
  headers.host = cleanHost || authoritativeHost;
  headers['x-forwarded-proto'] = 'https';
  headers['x-forwarded-host'] = authoritativeHost;
  const forwardedFor = buildSingleForwardedFor(
    headers['x-forwarded-for'],
    req.socket.remoteAddress,
  );
  if (forwardedFor) {
    headers['x-forwarded-for'] = forwardedFor;
  } else {
    delete headers['x-forwarded-for'];
  }
  return headers;
}

function isValidUpgradeRequestTarget(method: string | undefined, url: string | undefined): boolean {
  if (!method || !VALID_HTTP_METHOD_PATTERN.test(method)) return false;
  if (!url || !url.startsWith('/') || HEADER_CTRL_PATTERN.test(url)) return false;
  return true;
}

function formatUpgradeRequestHead(req: IncomingMessage, authoritativeHost: string): string {
  const method = req.method ?? 'GET';
  const url = req.url ?? '/';
  const lines: string[] = [`${method} ${url} HTTP/1.1`];
  const rawHost = typeof req.headers.host === 'string' ? req.headers.host.trim() : '';
  const safeHost = rawHost && !HEADER_CTRL_PATTERN.test(rawHost) ? rawHost : authoritativeHost;
  let sawHost = false;
  const existingXff: string[] = [];

  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const rawKey = req.rawHeaders[i]!;
    const rawVal = req.rawHeaders[i + 1] ?? '';
    if (HEADER_CTRL_PATTERN.test(rawKey) || HEADER_CTRL_PATTERN.test(rawVal)) continue;
    const lower = rawKey.toLowerCase();
    if (lower === 'x-forwarded-proto' || lower === 'x-forwarded-host') continue;
    if (lower === 'x-forwarded-for') {
      existingXff.push(rawVal);
      continue;
    }
    if (lower === 'host') {
      if (!sawHost) {
        sawHost = true;
        lines.push(`Host: ${safeHost}`);
      }
      continue;
    }
    lines.push(`${rawKey}: ${rawVal}`);
  }
  if (!sawHost) lines.push(`Host: ${safeHost}`);
  lines.push('X-Forwarded-Proto: https');
  lines.push(`X-Forwarded-Host: ${authoritativeHost}`);
  const mergedXff = buildSingleForwardedFor(existingXff, req.socket.remoteAddress);
  if (mergedXff) {
    lines.push(`X-Forwarded-For: ${mergedXff}`);
  }
  lines.push('', '');
  return lines.join('\r\n');
}

function formatBindError(error: unknown, bindHost: string, port: number): string {
  const err = error as NodeJS.ErrnoException | undefined;
  if (err?.code === 'EADDRINUSE') {
    return `端口 ${bindHost}:${port} 已被占用，请改用其他端口（如 --port ${port === 65535 ? 8443 : port + 1}）。`;
  }
  if (err?.code === 'EADDRNOTAVAIL') {
    return `本机不存在可绑定的网卡地址 ${bindHost}，请确认局域网 IP 是否已变更。`;
  }
  if (err?.code === 'EACCES') {
    return `无权绑定端口 ${bindHost}:${port}，请改用 1024 以上端口。`;
  }
  return error instanceof Error ? error.message : String(error);
}

/**
 * In-process zero-config LAN HTTPS reverse proxy manager.
 * Binds `https://<bindHost>:<port>` alongside the local `127.0.0.1:<targetPort>` Fastify server
 * and proxies HTTP/2 and HTTP/1.1 requests, unbuffered SSE and HTTP/1.1 WebSocket upgrades
 * for devices and plugins without restarting `pier serve`.
 */
export class LanTlsManager {
  private readonly dir: string;
  private readonly configPath: string;
  private readonly defaultPort: number;
  private readonly getTargetPort: () => number;
  private readonly log?: LanTlsLogger;
  private readonly detectIp: () => string | undefined;

  private server?: http2.Http2SecureServer;
  private readonly activeSockets = new Set<Duplex>();
  private enabled = false;
  private active = false;
  private bindHost?: string;
  private port?: number;
  private pin?: string;
  private leafExpiresAt?: number;
  private ca?: LanCaInfo;
  private caDownload?: import('node:http').Server;
  private usingCustomCert = false;
  private lastError?: string;
  private queue: Promise<void> = Promise.resolve();

  constructor(options: LanTlsManagerOptions) {
    this.dir = join(options.stateDir, 'lan-tls');
    this.configPath = join(this.dir, 'config.json');
    this.defaultPort = options.defaultPort;
    this.getTargetPort = options.getTargetPort;
    this.log = options.log;
    this.detectIp = options.detectIp ?? (() => detectLanIpv4());
    const stored = readExistingLanConfig(this.configPath);
    if (stored) {
      this.enabled = stored.enabled === true;
      this.bindHost = stored.bindHost;
      this.port = stored.port;
    }
    this.ca = readExistingLanCaInfo(this.dir);
  }

  origin(): string | undefined {
    if (!this.active || !this.bindHost || !this.port) return undefined;
    return formatLanHttpsOrigin(this.bindHost, this.port);
  }

  publicPin(): string | undefined {
    return this.active ? this.pin : undefined;
  }

  caCertificate(): LanCaInfo | undefined {
    const custom = this.active
      ? this.usingCustomCert
      : hasCustomCertificatePaths(this.dir, readExistingLanConfig(this.configPath));
    if (custom) return undefined;
    if (this.ca) return this.ca;
    const existing = readExistingLanCaInfo(this.dir);
    if (existing) this.ca = existing;
    return existing;
  }

  private caDownloadSource() {
    if (!this.active || !this.ca || !this.bindHost || !isRfc1918Ipv4(this.bindHost)) return;
    return { bindHost: this.bindHost, ca: this.ca };
  }

  createLanCaDownload() {
    return this.runSerialized(async () => {
      const source = this.caDownloadSource();
      if (!source) {
        throw new PierError(
          'lan_ca_download_unavailable',
          '扫码下载需要在私有 IPv4 地址上开启使用托管根证书的局域网 HTTPS 入口。',
          409,
        );
      }
      closeLanCaDownload(this.caDownload);
      const { server, download } = await startLanCaDownload(source.bindHost, source.ca, {
        workspaceOrigin: this.origin(),
      });
      this.caDownload = server;
      server.once('close', () => {
        if (this.caDownload === server) this.caDownload = undefined;
      });
      return download;
    });
  }

  status(): LanExposureStatus {
    const detectedLanIp = this.detectIp();
    const origin = this.origin();
    const ca = this.caCertificate();
    return {
      enabled: this.enabled,
      active: this.active,
      caDownloadAvailable: !!this.caDownloadSource(),
      ...(origin && { origin }),
      ...(this.bindHost && { bindHost: this.bindHost }),
      ...(this.port !== undefined && { port: this.port }),
      ...(this.active && this.pin && { pin: this.pin }),
      ...(ca
        ? {
            caAvailable: true,
            caFingerprint: ca.fingerprint,
            caSubject: ca.subject,
            caExpiresAt: ca.expiresAt,
          }
        : { caAvailable: false }),
      ...(detectedLanIp && { detectedLanIp }),
      ...(this.lastError && { error: this.lastError }),
    };
  }

  private runSerialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  /** Called on daemon boot after Fastify listens. Never throws so `pier serve` stays healthy. */
  startIfEnabled(): Promise<void> {
    return this.runSerialized(async () => {
      const stored = readExistingLanConfig(this.configPath);
      if (!stored?.enabled) {
        this.enabled = false;
        this.lastError = undefined;
        return;
      }
      this.enabled = true;
      const resolvedHost = stored.bindHost
        ? (() => {
            try {
              return normalizeLanBindHost(stored.bindHost);
            } catch {
              return undefined;
            }
          })()
        : this.detectIp();
      const targetPort = stored.port ?? this.defaultPort;
      if (!resolvedHost) {
        this.lastError = '未探测到可用的本机局域网 IPv4 地址。';
        this.log?.warn?.({ error: this.lastError }, 'pier.lan_tls.startup_failed');
        return;
      }
      try {
        await this.startListener(resolvedHost, targetPort, stored, true);
      } catch (error) {
        const message = formatBindError(error, resolvedHost, targetPort);
        this.bindHost = resolvedHost;
        this.port = targetPort;
        this.active = false;
        this.pin = undefined;
        this.lastError = message;
        this.log?.warn?.(
          { bindHost: resolvedHost, port: targetPort, error: message },
          'pier.lan_tls.startup_failed',
        );
      }
    });
  }

  enable(input: EnableLanExposureInput = {}): Promise<LanExposureStatus> {
    return this.runSerialized(async () => {
      const stored = readExistingLanConfig(this.configPath);
      const rawHost = input.host?.trim();
      const bindHost = rawHost ? normalizeLanBindHost(rawHost) : this.detectIp();
      if (!bindHost) {
        throw new PierError(
          'lan_ip_not_found',
          '未探测到可用的本机局域网 IPv4 地址，请通过 --host <ip> 显式指定。',
          400,
        );
      }
      const port = input.port ?? stored?.port ?? this.defaultPort;
      if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new PierError('invalid_port', '局域网 HTTPS 端口必须是 1 到 65535 的整数。', 400);
      }
      const renewLeaf =
        !this.usingCustomCert &&
        this.leafExpiresAt !== undefined &&
        this.leafExpiresAt <= Date.now() + MANAGED_LEAF_RENEW_WINDOW_MS;
      if (
        this.active &&
        this.bindHost === bindHost &&
        this.port === port &&
        this.pin &&
        !renewLeaf
      ) {
        this.enabled = true;
        this.lastError = undefined;
        return this.status();
      }
      try {
        await this.startListener(bindHost, port, stored, true);
      } catch (error) {
        if (error instanceof PierError) throw error;
        const message = formatBindError(error, bindHost, port);
        this.lastError = message;
        throw new PierError('lan_tls_bind_failed', message, 409);
      }
      return this.status();
    });
  }

  disable(): Promise<LanExposureStatus> {
    return this.runSerialized(async () => {
      await this.stopListener();
      this.enabled = false;
      this.lastError = undefined;
      const stored = readExistingLanConfig(this.configPath);
      if (stored || this.bindHost) {
        await mkdir(this.dir, { recursive: true, mode: 0o700 });
        await chmod(this.dir, 0o700);
        const nextConfig: LanTlsConfigFile = {
          enabled: false,
          bindHost: this.bindHost ?? stored?.bindHost ?? '',
          port: this.port ?? stored?.port ?? this.defaultPort,
          certPath: stored?.certPath ?? join(this.dir, 'tls.crt'),
          keyPath: stored?.keyPath ?? join(this.dir, 'tls.key'),
          updatedAt: new Date().toISOString(),
        };
        await writeFileAtomic(this.configPath, JSON.stringify(nextConfig, null, 2) + '\n', 0o600);
      }
      return this.status();
    });
  }

  /** Graceful shutdown: stops the HTTPS listener without mutating persisted `enabled` state. */
  close(): Promise<void> {
    return this.runSerialized(async () => {
      await this.stopListener();
    });
  }

  private async startListener(
    bindHost: string,
    port: number,
    stored: Partial<LanTlsConfigFile> | undefined,
    persist: boolean,
  ): Promise<void> {
    await this.stopListener();
    const cert = await ensureLanCertificate(this.dir, bindHost, stored);
    let authoritativeHost = formatLanAuthority(bindHost, port);

    const server = http2.createSecureServer({
      key: cert.keyPem,
      cert: cert.chainPem,
      allowHTTP1: true,
    });
    server.on('connection', (socket) => {
      this.activeSockets.add(socket);
      socket.once('close', () => this.activeSockets.delete(socket));
    });
    server.on('request', (req, res) => this.proxyHttpRequest(req, res, authoritativeHost));
    server.on('upgrade', (req, clientSocket, head) =>
      this.proxyWebSocketUpgrade(req, clientSocket, head, authoritativeHost),
    );

    await new Promise<void>((resolveListen, rejectListen) => {
      const onError = (err: Error) => {
        server.removeListener('listening', onListening);
        rejectListen(err);
      };
      const onListening = () => {
        server.removeListener('error', onError);
        resolveListen();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(port, bindHost);
    });

    const boundAddress = server.address();
    const actualPort = boundAddress && typeof boundAddress === 'object' ? boundAddress.port : port;
    authoritativeHost = formatLanAuthority(bindHost, actualPort);
    this.server = server;
    this.enabled = true;
    this.active = true;
    this.bindHost = bindHost;
    this.port = actualPort;
    this.pin = cert.pin;
    this.leafExpiresAt = new X509Certificate(cert.certPem).validToDate.getTime();
    this.ca = cert.ca;
    this.usingCustomCert = !cert.ca;
    this.lastError = undefined;

    if (persist) {
      // A temporary managed fallback must not replace the user's configured paths.
      const paths = hasCustomCertificatePaths(this.dir, stored) ? stored : cert;
      const configRecord: LanTlsConfigFile = {
        enabled: true,
        bindHost,
        port: actualPort,
        certPath: paths.certPath,
        keyPath: paths.keyPath,
        updatedAt: new Date().toISOString(),
      };
      await writeFileAtomic(this.configPath, JSON.stringify(configRecord, null, 2) + '\n', 0o600);
    }

    this.log?.info?.(
      {
        origin: formatLanHttpsOrigin(bindHost, actualPort),
        bindHost,
        port: actualPort,
        regenerated: cert.regenerated,
      },
      'pier.lan_tls.listening',
    );
  }

  private async stopListener(): Promise<void> {
    closeLanCaDownload(this.caDownload);
    const server = this.server;
    this.server = undefined;
    this.active = false;
    this.pin = undefined;
    this.leafExpiresAt = undefined;
    if (!server) return;
    for (const socket of [...this.activeSockets]) {
      socket.destroy();
    }
    this.activeSockets.clear();
    await new Promise<void>((resolveClose) => {
      server.close(() => resolveClose());
    });
  }

  private proxyHttpRequest(
    req: IncomingMessage | http2.Http2ServerRequest,
    res: ServerResponse | http2.Http2ServerResponse,
    authoritativeHost: string,
  ): void {
    const isHttp2 = res instanceof http2.Http2ServerResponse;
    const isClosed = () => (isHttp2 ? res.stream.closed || res.stream.destroyed : res.destroyed);
    const abortResponse = () => {
      if (isClosed() || res.writableEnded) return;
      if (isHttp2) res.stream.close(http2.constants.NGHTTP2_INTERNAL_ERROR);
      else res.destroy();
    };
    const badGateway = () => {
      if (isClosed()) return;
      if (res.headersSent) return abortResponse();
      res.statusCode = 502;
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          error: { code: 'bad_gateway', message: '无法连接本机 Pier 守护进程。' },
        }),
      );
    };
    const targetPort = this.getTargetPort();
    const headers = buildForwardedHeaders(req, authoritativeHost);
    const upstreamReq = httpRequest(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        method: req.method,
        path: req.url,
        headers,
      },
      (upstreamRes) => {
        upstreamRes.once('error', abortResponse);
        if (isClosed() || res.headersSent) {
          upstreamRes.destroy();
          return;
        }
        const status = upstreamRes.statusCode ?? 502;
        if (isHttp2) {
          // Node's HTTP/2 writeHead throws on nonstandard HTTP/1.1 status codes.
          if (status < 200 || status > 599) {
            upstreamRes.destroy();
            badGateway();
            return;
          }
          res.writeHead(status, endToEndHeaders(upstreamRes.headers));
        } else {
          res.writeHead(status, upstreamRes.headers);
        }
        const contentType = upstreamRes.headers['content-type'] ?? '';
        if (contentType.includes('text/event-stream')) {
          upstreamReq.setTimeout(0);
          // HTTP/2 sends headers with writeHead and shares its socket across streams.
          if (!isHttp2) {
            req.socket.setNoDelay(true);
            req.socket.setTimeout(0);
            res.setTimeout(0);
            res.flushHeaders();
          }
        }
        upstreamRes.pipe(res);
      },
    );

    const destroyUpstream = () => {
      if (!upstreamReq.destroyed) upstreamReq.destroy();
    };
    if (isHttp2) res.stream.once('aborted', destroyUpstream);
    req.once('error', () => {
      destroyUpstream();
      abortResponse();
    });
    res.once('error', destroyUpstream);
    res.once('close', () => {
      if (!res.writableEnded) destroyUpstream();
    });

    upstreamReq.once('error', badGateway);
    req.pipe(upstreamReq);
  }

  private proxyWebSocketUpgrade(
    req: IncomingMessage,
    clientSocket: Duplex,
    head: Buffer,
    authoritativeHost: string,
  ): void {
    if (!isValidUpgradeRequestTarget(req.method, req.url)) {
      if (!clientSocket.destroyed) {
        clientSocket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
        clientSocket.destroy();
      }
      return;
    }

    const targetPort = this.getTargetPort();
    const upstreamSocket = netConnect({ host: '127.0.0.1', port: targetPort });
    this.activeSockets.add(clientSocket);
    this.activeSockets.add(upstreamSocket);

    const release = () => {
      this.activeSockets.delete(clientSocket);
      this.activeSockets.delete(upstreamSocket);
    };
    const abortBoth = () => {
      release();
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.once('connect', () => {
      if ('setNoDelay' in clientSocket && typeof clientSocket.setNoDelay === 'function') {
        clientSocket.setNoDelay(true);
      }
      if ('setTimeout' in clientSocket && typeof clientSocket.setTimeout === 'function') {
        clientSocket.setTimeout(0);
      }
      upstreamSocket.setNoDelay(true);
      upstreamSocket.setTimeout(0);
      upstreamSocket.write(formatUpgradeRequestHead(req, authoritativeHost));
      if (head.length > 0) upstreamSocket.write(head);
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    upstreamSocket.once('error', abortBoth);
    upstreamSocket.once('close', abortBoth);
    clientSocket.once('error', abortBoth);
    clientSocket.once('close', abortBoth);
  }
}
