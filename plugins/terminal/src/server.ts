import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { realpath, stat } from 'node:fs/promises';
import type { ServerResponse } from 'node:http';
import { basename, sep } from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { PierError } from '@ai-pier/core';
import type { PierPluginServerHost } from '@ai-pier/core/plugin';
import {
  clampCols,
  clampRows,
  terminalLimits,
  type CreateTerminalInput,
  type CreateTerminalResponse,
  type TerminalBackend,
  type TerminalChunkEvent,
  type TerminalExitEvent,
  type TerminalPluginOptions,
  type TerminalReadyEvent,
  type TerminalResizeEvent,
  type TerminalSessionInfo,
  type TerminalStreamTokenResponse,
} from './model.ts';
import { spawnPortablePty, type PtyProcess } from './pty.ts';

interface StreamSubscriber {
  res: ServerResponse;
  heartbeat: ReturnType<typeof setInterval>;
  closed: boolean;
  send(event: string, payload: unknown, id?: string): void;
  close(): void;
}

interface StreamTokenRecord {
  tokenHash: Buffer;
  termId: string;
  ownerId: string;
  expiresAt: number;
}

interface ManagedTerminal {
  id: string;
  ownerId: string;
  sessionId?: string;
  cwd: string;
  title: string;
  backend: TerminalBackend;
  cols: number;
  rows: number;
  status: 'running' | 'exited';
  createdAt: string;
  lastActivityAt: string;
  lastActivityMs: number;
  exitCode: number | null;
  signal: string | null;
  exitedAt?: string;
  pty: PtyProcess;
  seq: number;
  scrollback: TerminalChunkEvent[];
  scrollbackBytes: number;
  subscribers: Set<StreamSubscriber>;
}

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

function isPathInside(target: string, root: string): boolean {
  if (target === root) return true;
  const prefix = root.endsWith(sep) ? root : root + sep;
  return target.startsWith(prefix);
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

function resolveStringArrayOption(value: unknown, name: string): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || !item.trim())) {
    throw new Error(`Invalid terminal plugin option: ${name}`);
  }
  return value.map((item) => item.trim());
}

function formatSseFrame(event: string, payload: unknown, id?: string): string {
  const lines: string[] = [];
  if (id !== undefined) lines.push(`id: ${id}`);
  lines.push(`event: ${event}`);
  lines.push(`data: ${JSON.stringify(payload)}`);
  return lines.join('\n') + '\n\n';
}

export class TerminalManager {
  private readonly host: PierPluginServerHost;
  private readonly maxSessionsPerUser: number;
  private readonly maxTotalSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly maxScrollbackBytes: number;
  private readonly streamTokenTtlMs: number;
  private readonly allowedRoots?: readonly string[];
  private readonly shell?: string;
  private readonly ptyBackend: 'auto' | TerminalBackend;
  private readonly terminals = new Map<string, ManagedTerminal>();
  private readonly pendingCloses = new Set<Promise<unknown>>();
  private readonly streamTokens = new Map<string, StreamTokenRecord>();
  private readonly reaperTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(host: PierPluginServerHost, options: TerminalPluginOptions = {}) {
    this.host = host;
    const hostOpts = host.options;
    this.maxSessionsPerUser = resolveNumericOption(
      options.maxSessionsPerUser ?? hostOpts.maxSessionsPerUser,
      terminalLimits.defaultMaxSessionsPerUser,
      1,
      32,
      'maxSessionsPerUser',
    );
    this.maxTotalSessions = resolveNumericOption(
      options.maxTotalSessions ?? hostOpts.maxTotalSessions,
      terminalLimits.defaultMaxTotalSessions,
      1,
      128,
      'maxTotalSessions',
    );
    this.idleTimeoutMs = resolveNumericOption(
      options.idleTimeoutMs ?? hostOpts.idleTimeoutMs,
      terminalLimits.defaultIdleTimeoutMs,
      100,
      24 * 60 * 60 * 1000,
      'idleTimeoutMs',
    );
    this.maxScrollbackBytes = resolveNumericOption(
      options.maxScrollbackBytes ?? hostOpts.maxScrollbackBytes,
      terminalLimits.defaultScrollbackBytes,
      4096,
      4 * 1024 * 1024,
      'maxScrollbackBytes',
    );
    this.streamTokenTtlMs = resolveNumericOption(
      options.streamTokenTtlMs ?? hostOpts.streamTokenTtlMs,
      terminalLimits.defaultStreamTokenTtlMs,
      5_000,
      24 * 60 * 60 * 1000,
      'streamTokenTtlMs',
    );
    this.allowedRoots = resolveStringArrayOption(
      options.allowedRoots ?? hostOpts.allowedRoots,
      'allowedRoots',
    );
    const rawShell = options.shell ?? hostOpts.shell;
    if (rawShell !== undefined && (typeof rawShell !== 'string' || !rawShell.trim())) {
      throw new Error('Invalid terminal plugin option: shell');
    }
    this.shell = rawShell?.trim();
    const rawBackend = options.ptyBackend ?? hostOpts.ptyBackend ?? 'auto';
    if (
      rawBackend !== 'auto' &&
      rawBackend !== 'python-pty' &&
      rawBackend !== 'script-pty' &&
      rawBackend !== 'pipe'
    ) {
      throw new Error('Invalid terminal plugin option: ptyBackend');
    }
    this.ptyBackend = rawBackend;

    const sweepMs = Math.min(Math.max(Math.floor(this.idleTimeoutMs / 4), 50), 30_000);
    this.reaperTimer = setInterval(() => {
      void this.reapIdleAndExpired();
    }, sweepMs);
    this.reaperTimer.unref();
  }

  private toInfo(term: ManagedTerminal): TerminalSessionInfo {
    return {
      id: term.id,
      ownerId: term.ownerId,
      ...(term.sessionId && { sessionId: term.sessionId }),
      cwd: term.cwd,
      title: term.title,
      status: term.status,
      backend: term.backend,
      cols: term.cols,
      rows: term.rows,
      ...(term.status === 'running' && term.pty.pid !== undefined && { pid: term.pty.pid }),
      createdAt: term.createdAt,
      lastActivityAt: term.lastActivityAt,
      exitCode: term.exitCode,
      signal: term.signal,
      ...(term.exitedAt && { exitedAt: term.exitedAt }),
    };
  }

  private touch(term: ManagedTerminal) {
    const now = Date.now();
    term.lastActivityMs = now;
    term.lastActivityAt = new Date(now).toISOString();
  }

  async validateCwd(rawCwd: string): Promise<string> {
    const trimmed = rawCwd.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new PierError('invalid_cwd', '终端工作目录无效。', 400);
    }
    let resolved: string;
    try {
      resolved = await realpath(trimmed);
    } catch {
      throw new PierError('invalid_cwd', `工作目录不存在或无法访问：${trimmed}`, 400);
    }
    let stats;
    try {
      stats = await stat(resolved);
    } catch {
      throw new PierError('invalid_cwd', `工作目录无法访问：${trimmed}`, 400);
    }
    if (!stats.isDirectory()) {
      throw new PierError('invalid_cwd', `目标路径不是合法目录：${trimmed}`, 400);
    }
    if (this.allowedRoots?.length) {
      let permitted = false;
      for (const root of this.allowedRoots) {
        try {
          const realRoot = await realpath(root);
          if (isPathInside(resolved, realRoot)) {
            permitted = true;
            break;
          }
        } catch {
          /* skip non-existent root */
        }
      }
      if (!permitted) {
        throw new PierError(
          'terminal_cwd_forbidden',
          '目标工作目录不在允许访问的根目录范围内。',
          403,
        );
      }
    }
    return resolved;
  }

  issueStreamToken(term: ManagedTerminal): TerminalStreamTokenResponse {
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
    const term = this.terminals.get(termId);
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

  listAll(): ManagedTerminal[] {
    return [...this.terminals.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(termId: string): ManagedTerminal | undefined {
    return this.terminals.get(termId);
  }

  require(termId: string): ManagedTerminal {
    const found = this.terminals.get(termId);
    if (!found) {
      throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
    }
    return found;
  }

  info(term: ManagedTerminal): TerminalSessionInfo {
    return this.toInfo(term);
  }

  findReusable(opts: {
    ownerId: string;
    sessionId?: string;
    cwd: string;
  }): ManagedTerminal | undefined {
    for (const term of this.terminals.values()) {
      if (term.status !== 'running') continue;
      if (term.ownerId !== opts.ownerId) continue;
      if (opts.sessionId) {
        if (term.sessionId === opts.sessionId && term.cwd === opts.cwd) return term;
      } else if (!term.sessionId && term.cwd === opts.cwd) {
        return term;
      }
    }
    return undefined;
  }

  create(params: {
    id: string;
    ownerId: string;
    sessionId?: string;
    cwd: string;
    cols: number;
    rows: number;
    title?: string;
  }): ManagedTerminal {
    if (this.closed) {
      throw new PierError('terminal_closing', '终端服务正在关闭，无法新建会话。', 503);
    }
    let ownerRunning = 0;
    let totalRunning = 0;
    for (const existing of this.terminals.values()) {
      if (existing.status !== 'running') continue;
      totalRunning += 1;
      if (existing.ownerId === params.ownerId) ownerRunning += 1;
    }
    if (ownerRunning >= this.maxSessionsPerUser) {
      throw new PierError(
        'terminal_limit_exceeded',
        `当前用户并发终端数量已达上限（${this.maxSessionsPerUser}），请先关闭闲置终端。`,
        429,
      );
    }
    if (totalRunning >= this.maxTotalSessions) {
      throw new PierError(
        'terminal_limit_exceeded',
        `服务端并发终端总数已达上限（${this.maxTotalSessions}），请稍后重试。`,
        429,
      );
    }

    const pty = spawnPortablePty({
      cwd: params.cwd,
      cols: params.cols,
      rows: params.rows,
      shell: this.shell,
      backend: this.ptyBackend,
    });
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const fallbackTitle = basename(params.cwd) || params.cwd;
    const term: ManagedTerminal = {
      id: params.id,
      ownerId: params.ownerId,
      sessionId: params.sessionId,
      cwd: params.cwd,
      title: (params.title?.trim() || fallbackTitle).slice(0, terminalLimits.maxTitleChars),
      backend: pty.backend,
      cols: params.cols,
      rows: params.rows,
      status: 'running',
      createdAt: iso,
      lastActivityAt: iso,
      lastActivityMs: now,
      exitCode: null,
      signal: null,
      pty,
      seq: 0,
      scrollback: [],
      scrollbackBytes: 0,
      subscribers: new Set(),
    };

    this.terminals.set(term.id, term);

    pty.onData((chunk) => {
      if (!this.terminals.has(term.id)) return;
      this.touch(term);
      const item: TerminalChunkEvent = {
        seq: ++term.seq,
        data: chunk,
        ts: term.lastActivityAt,
      };
      const bytes = Buffer.byteLength(chunk, 'utf8');
      term.scrollback.push(item);
      term.scrollbackBytes += bytes;
      while (term.scrollbackBytes > this.maxScrollbackBytes && term.scrollback.length > 1) {
        const dropped = term.scrollback.shift()!;
        term.scrollbackBytes -= Buffer.byteLength(dropped.data, 'utf8');
      }
      for (const sub of [...term.subscribers]) {
        sub.send('data', item, String(item.seq));
      }
    });

    pty.onExit(({ exitCode, signal }) => {
      if (term.status === 'exited') return;
      term.status = 'exited';
      term.exitCode = exitCode;
      term.signal = signal;
      term.exitedAt = new Date().toISOString();
      this.touch(term);
      const exitPayload: TerminalExitEvent = {
        termId: term.id,
        exitCode,
        signal,
        exitedAt: term.exitedAt,
      };
      for (const sub of [...term.subscribers]) {
        sub.send('exit', exitPayload);
        sub.close();
      }
      term.subscribers.clear();
      if (!this.closed && this.terminals.has(term.id)) {
        this.emitEventSafe({
          type: 'session.exited',
          resourceId: term.id,
          ...(term.sessionId && { sessionId: term.sessionId }),
          ownerId: term.ownerId,
          payload: { exitCode, signal },
        });
      }
    });

    this.emitEventSafe({
      type: 'session.started',
      resourceId: term.id,
      ...(term.sessionId && { sessionId: term.sessionId }),
      ownerId: term.ownerId,
      payload: { cwd: term.cwd, backend: term.backend },
    });

    return term;
  }

  writeInput(term: ManagedTerminal, data: string): number {
    if (term.status !== 'running') {
      throw new PierError('terminal_exited', '终端会话已退出，无法继续输入。', 409);
    }
    const bytes = Buffer.byteLength(data, 'utf8');
    if (bytes > terminalLimits.maxInputBytes) {
      throw new PierError('invalid_request', '单次输入内容过长。', 400);
    }
    this.touch(term);
    term.pty.write(data);
    return bytes;
  }

  resize(term: ManagedTerminal, cols: number, rows: number) {
    if (term.status !== 'running') {
      throw new PierError('terminal_exited', '终端会话已退出，无法调整尺寸。', 409);
    }
    term.cols = clampCols(cols);
    term.rows = clampRows(rows);
    this.touch(term);
    term.pty.resize(term.cols, term.rows);
    const resizePayload: TerminalResizeEvent = { cols: term.cols, rows: term.rows };
    for (const sub of [...term.subscribers]) {
      sub.send('resize', resizePayload);
    }
    return resizePayload;
  }

  attachStream(
    term: ManagedTerminal,
    req: FastifyRequest,
    reply: FastifyReply,
    afterSeq: number,
  ): void {
    this.touch(term);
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
    const res = reply.raw;
    res.writeHead(200, outHeaders);
    res.flushHeaders?.();

    const subscriber: StreamSubscriber = {
      res,
      closed: false,
      heartbeat: setInterval(() => {
        if (subscriber.closed || res.writableEnded || res.destroyed) {
          subscriber.close();
          return;
        }
        try {
          res.write(': keepalive\n\n');
        } catch {
          subscriber.close();
        }
      }, 20_000),
      send(event, payload, id) {
        if (subscriber.closed || res.writableEnded || res.destroyed) return;
        try {
          res.write(formatSseFrame(event, payload, id));
        } catch {
          subscriber.close();
        }
      },
      close() {
        if (subscriber.closed) return;
        subscriber.closed = true;
        clearInterval(subscriber.heartbeat);
        term.subscribers.delete(subscriber);
        if (!res.writableEnded && !res.destroyed) {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        }
      },
    };
    subscriber.heartbeat.unref();

    const readyPayload: TerminalReadyEvent = {
      termId: term.id,
      status: term.status,
      cwd: term.cwd,
      cols: term.cols,
      rows: term.rows,
      backend: term.backend,
      seq: term.seq,
      exitCode: term.exitCode,
      signal: term.signal,
    };
    subscriber.send('ready', readyPayload, String(term.seq));

    for (const item of term.scrollback) {
      if (item.seq > afterSeq) {
        subscriber.send('data', item, String(item.seq));
      }
    }

    if (term.status === 'exited') {
      const exitPayload: TerminalExitEvent = {
        termId: term.id,
        exitCode: term.exitCode,
        signal: term.signal,
        exitedAt: term.exitedAt ?? new Date().toISOString(),
      };
      subscriber.send('exit', exitPayload);
      subscriber.close();
      return;
    }

    term.subscribers.add(subscriber);
    req.raw.once('close', () => subscriber.close());
    res.once('close', () => subscriber.close());
    res.once('error', () => subscriber.close());
  }

  private emitEventSafe(event: Parameters<PierPluginServerHost['emitPluginEvent']>[0]) {
    if (this.closed) return;
    try {
      this.host.emitPluginEvent(event);
    } catch {
      /* Ignore plugin event writes once the host server is shutting down. */
    }
  }

  async closeTerminal(termId: string, options: { silent?: boolean } = {}): Promise<boolean> {
    const term = this.terminals.get(termId);
    if (!term) return false;
    this.terminals.delete(termId);
    this.revokeTokensForTerminal(termId);
    for (const sub of [...term.subscribers]) {
      sub.close();
    }
    term.subscribers.clear();
    const task = term.pty.close();
    this.pendingCloses.add(task);
    try {
      await task;
    } finally {
      this.pendingCloses.delete(task);
    }
    if (!options.silent) {
      this.emitEventSafe({
        type: 'session.closed',
        resourceId: term.id,
        ...(term.sessionId && { sessionId: term.sessionId }),
        ownerId: term.ownerId,
      });
    }
    return true;
  }

  private async reapIdleAndExpired() {
    const now = Date.now();
    for (const [key, record] of this.streamTokens) {
      if (record.expiresAt <= now) this.streamTokens.delete(key);
    }
    const staleIds: string[] = [];
    for (const term of this.terminals.values()) {
      if (now - term.lastActivityMs > this.idleTimeoutMs) {
        staleIds.push(term.id);
      }
    }
    for (const termId of staleIds) {
      this.host.log('info', 'pier.terminal.reap_idle', { termId });
      await this.closeTerminal(termId);
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    clearInterval(this.reaperTimer);
    this.streamTokens.clear();
    const ids = [...this.terminals.keys()];
    await Promise.all([
      ...ids.map((id) => this.closeTerminal(id, { silent: true })),
      ...[...this.pendingCloses],
    ]);
  }
}

export function registerTerminalServer(
  host: PierPluginServerHost,
  options: TerminalPluginOptions = {},
): { close(): Promise<void> } {
  const manager = new TerminalManager(host, options);
  const streamGrants = new WeakMap<object, StreamTokenRecord>();

  async function assertTerminalAccess(req: FastifyRequest, term: ManagedTerminal): Promise<void> {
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

  host.registerRoutes(
    (rawApi) => {
      const api = rawApi as FastifyInstance;

      // Ensure open SSE streams & PTY child processes are closed before Fastify waits on active sockets.
      api.addHook('preClose', async () => {
        await manager.closeAll();
      });

      api.get<{ Querystring: { sessionId?: string; includeExited?: string } }>(
        '/plugins/terminal/sessions',
        {
          schema: {
            querystring: {
              type: 'object',
              additionalProperties: false,
              properties: {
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
          const visible: TerminalSessionInfo[] = [];
          for (const term of manager.listAll()) {
            if (req.query.sessionId && term.sessionId !== req.query.sessionId) continue;
            if (!includeExited && term.status !== 'running') continue;
            const allowed = await host.authorizeResource(req, 'manage', {
              type: 'terminal',
              id: term.id,
              ownerId: term.ownerId,
            });
            if (allowed) visible.push(manager.info(term));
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
                sessionId: { type: 'string', minLength: 1, maxLength: 200 },
                cwd: { type: 'string', minLength: 1, maxLength: 2048 },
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

          let targetSessionCwd: string | undefined;
          let targetTitle = req.body.title;
          if (req.body.sessionId) {
            const catalog = await host.listSessions();
            const found = catalog.sessions.find((s) => s.id === req.body.sessionId);
            if (!found) {
              throw new PierError('session_not_found', '目标会话不存在，无法绑定终端。', 404);
            }
            targetSessionCwd = found.cwd;
            if (!targetTitle && found.title) {
              targetTitle = found.title;
            }
          }

          const rawCwd = req.body.cwd ?? targetSessionCwd;
          if (!rawCwd) {
            throw new PierError(
              'invalid_request',
              '启动终端必须提供有效的 sessionId 或 cwd 目录。',
              400,
            );
          }
          const resolvedCwd = await manager.validateCwd(rawCwd);

          // If both sessionId and explicit cwd were passed and the session cwd exists locally,
          // ensure requested cwd stays inside the session's workspace root.
          if (req.body.sessionId && req.body.cwd && targetSessionCwd) {
            let realSessionCwd: string | undefined;
            try {
              realSessionCwd = await realpath(targetSessionCwd);
            } catch {
              realSessionCwd = undefined;
            }
            if (realSessionCwd && !isPathInside(resolvedCwd, realSessionCwd)) {
              throw new PierError(
                'terminal_cwd_mismatch',
                '指定工作目录超出目标会话目录范围。',
                403,
              );
            }
          }

          const shouldReuse = req.body.reuse ?? Boolean(req.body.sessionId);
          if (shouldReuse) {
            const existing = manager.findReusable({
              ownerId,
              sessionId: req.body.sessionId,
              cwd: resolvedCwd,
            });
            if (existing) {
              const allowed = await host.authorizeResource(req, 'manage', {
                type: 'terminal',
                id: existing.id,
                ownerId: existing.ownerId,
              });
              if (allowed) {
                const token = manager.issueStreamToken(existing);
                const payload: CreateTerminalResponse = {
                  terminal: manager.info(existing),
                  reused: true,
                  streamToken: token.streamToken,
                  streamExpiresAt: token.streamExpiresAt,
                };
                return reply.code(200).send(payload);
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

          const created = manager.create({
            id: termId,
            ownerId,
            sessionId: req.body.sessionId,
            cwd: resolvedCwd,
            cols: clampCols(req.body.cols),
            rows: clampRows(req.body.rows),
            title: targetTitle,
          });
          const token = manager.issueStreamToken(created);
          const payload: CreateTerminalResponse = {
            terminal: manager.info(created),
            reused: false,
            streamToken: token.streamToken,
            streamExpiresAt: token.streamExpiresAt,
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
          return { terminal: manager.info(term) };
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
          manager.attachStream(term, req, reply, afterSeq);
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
          const bytes = manager.writeInput(term, req.body.data);
          return { ok: true, bytes };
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
          const size = manager.resize(term, req.body.cols, req.body.rows);
          return { ok: true, ...size };
        },
      );

      api.delete<{ Params: { termId: string } }>(
        '/plugins/terminal/sessions/:termId',
        { schema: { params: termIdParamSchema } },
        async (req) => {
          const term = manager.require(req.params.termId);
          await assertTerminalAccess(req, term);
          await manager.closeTerminal(term.id);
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
