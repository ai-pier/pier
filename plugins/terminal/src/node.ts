import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import type { PierDeviceStream, PierNodePluginHost } from '@ai-pier/core/plugin';
import {
  clampCols,
  clampRows,
  TERMINAL_STREAM_TYPE,
  terminalLimits,
  type NodeClosePtyParams,
  type NodeCreatePtyParams,
  type NodeGetPtyParams,
  type NodeListPtysParams,
  type NodeResizePtyParams,
  type NodeWritePtyParams,
  type TerminalBackend,
  type TerminalExitEvent,
  type TerminalPluginOptions,
  type TerminalReadyEvent,
  type TerminalSessionInfo,
  type TerminalShellsResponse,
  type TerminalSignal,
} from './model.ts';
import {
  detectTerminalBackend,
  isExecutableShell,
  listAvailableShells,
  resolveShell,
  spawnPortablePty,
  type PtyProcess,
} from './pty.ts';

interface ScrollbackChunk {
  seq: number;
  bytes: Buffer;
}

interface AttachedStream {
  stream: PierDeviceStream;
  closeOnDisconnect: boolean;
  backpressured: boolean;
  sendBytes(bytes: Buffer): void;
  sendControl(type: string, payload?: Record<string, unknown>): void;
  close(code?: number, reason?: string): void;
}

interface NodeManagedPty {
  id: string;
  ownerId: string;
  sessionId?: string;
  cwd: string;
  shell: string;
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
  scrollback: ScrollbackChunk[];
  scrollbackBytes: number;
  streams: Set<AttachedStream>;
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

function isValidSignal(value: unknown): value is TerminalSignal {
  return value === 'SIGINT' || value === 'SIGTERM' || value === 'SIGKILL';
}

export class NodeTerminalManager {
  private readonly host: PierNodePluginHost;
  private readonly maxSessionsPerUser: number;
  private readonly maxTotalSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly maxScrollbackBytes: number;
  private readonly allowedRoots?: readonly string[];
  private readonly configuredShell?: string;
  private readonly ptyBackend: 'auto' | TerminalBackend;
  private readonly ptys = new Map<string, NodeManagedPty>();
  private readonly pendingCloses = new Set<Promise<unknown>>();
  private readonly reaperTimer: ReturnType<typeof setInterval>;
  private closed = false;

  constructor(host: PierNodePluginHost, options: TerminalPluginOptions = {}) {
    this.host = host;
    const cfg = host.config;
    this.maxSessionsPerUser = resolveNumericOption(
      options.maxSessionsPerUser ?? cfg.maxSessionsPerUser,
      terminalLimits.defaultMaxSessionsPerUser,
      1,
      32,
      'maxSessionsPerUser',
    );
    this.maxTotalSessions = resolveNumericOption(
      options.maxTotalSessions ?? cfg.maxTotalSessions,
      terminalLimits.defaultMaxTotalSessions,
      1,
      128,
      'maxTotalSessions',
    );
    this.idleTimeoutMs = resolveNumericOption(
      options.idleTimeoutMs ?? cfg.idleTimeoutMs,
      terminalLimits.defaultIdleTimeoutMs,
      100,
      24 * 60 * 60 * 1000,
      'idleTimeoutMs',
    );
    this.maxScrollbackBytes = resolveNumericOption(
      options.maxScrollbackBytes ?? cfg.maxScrollbackBytes,
      terminalLimits.defaultScrollbackBytes,
      4096,
      4 * 1024 * 1024,
      'maxScrollbackBytes',
    );
    this.allowedRoots = resolveStringArrayOption(
      options.allowedRoots ?? cfg.allowedRoots,
      'allowedRoots',
    );
    const rawShell = options.shell ?? cfg.shell;
    if (rawShell !== undefined && (typeof rawShell !== 'string' || !rawShell.trim())) {
      throw new Error('Invalid terminal plugin option: shell');
    }
    this.configuredShell = rawShell?.trim();
    const rawBackend = options.ptyBackend ?? cfg.ptyBackend ?? 'auto';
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
      void this.reapIdle();
    }, sweepMs);
    this.reaperTimer.unref();
  }

  private toInfo(term: NodeManagedPty): TerminalSessionInfo {
    return {
      id: term.id,
      ownerId: term.ownerId,
      deviceId: this.host.deviceId,
      deviceName: this.host.deviceName,
      ...(term.sessionId && { sessionId: term.sessionId }),
      cwd: term.cwd,
      shell: term.shell,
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

  private touch(term: NodeManagedPty) {
    const now = Date.now();
    term.lastActivityMs = now;
    term.lastActivityAt = new Date(now).toISOString();
  }

  private syncPtyFlowControl(term: NodeManagedPty) {
    let anyPaused = false;
    for (const sub of term.streams) {
      if (sub.backpressured) {
        anyPaused = true;
        break;
      }
    }
    if (anyPaused) term.pty.pause?.();
    else term.pty.resume?.();
  }

  async resolveDefaultCwd(): Promise<string> {
    if (this.allowedRoots?.length) {
      for (const root of this.allowedRoots) {
        try {
          const resolved = await realpath(root);
          const stats = await stat(resolved);
          if (stats.isDirectory()) return resolved;
        } catch {
          /* try next root */
        }
      }
    }
    for (const candidate of [homedir(), process.cwd()]) {
      try {
        const resolved = await realpath(candidate);
        const stats = await stat(resolved);
        if (stats.isDirectory()) return resolved;
      } catch {
        /* try fallback */
      }
    }
    return process.cwd();
  }

  async validateCwd(rawCwd?: string, sessionCwd?: string): Promise<string> {
    const chosen = rawCwd?.trim() || sessionCwd?.trim() || (await this.resolveDefaultCwd());
    if (!chosen || chosen.includes('\0')) {
      throw new PierError('invalid_cwd', '终端工作目录无效。', 400);
    }
    const candidate = this.host.resolveLocalPath(chosen);
    let resolved: string;
    try {
      resolved = await realpath(candidate);
    } catch {
      throw new PierError('invalid_cwd', `工作目录不存在或无法访问：${chosen}`, 400);
    }
    let stats;
    try {
      stats = await stat(resolved);
    } catch {
      throw new PierError('invalid_cwd', `工作目录无法访问：${chosen}`, 400);
    }
    if (!stats.isDirectory()) {
      throw new PierError('invalid_cwd', `目标路径不是合法目录：${chosen}`, 400);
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
    if (rawCwd?.trim() && sessionCwd?.trim()) {
      let realSessionCwd: string | undefined;
      try {
        realSessionCwd = await realpath(this.host.resolveLocalPath(sessionCwd.trim()));
      } catch {
        realSessionCwd = undefined;
      }
      if (realSessionCwd && !isPathInside(resolved, realSessionCwd)) {
        throw new PierError('terminal_cwd_mismatch', '指定工作目录超出目标会话目录范围。', 403);
      }
    }
    return resolved;
  }

  async listShells(): Promise<TerminalShellsResponse> {
    const shells = listAvailableShells(this.configuredShell);
    const defaultShell = resolveShell(this.configuredShell);
    const defaultCwd = await this.resolveDefaultCwd();
    return {
      deviceId: this.host.deviceId,
      deviceName: this.host.deviceName,
      platform: `${process.platform}/${process.arch}`,
      backend: detectTerminalBackend(this.ptyBackend),
      defaultShell,
      defaultCwd,
      shells,
    };
  }

  async createPty(params: NodeCreatePtyParams): Promise<TerminalSessionInfo> {
    if (this.closed) {
      throw new PierError('terminal_closing', '终端服务正在关闭，无法新建会话。', 503);
    }
    if (!params?.termId || typeof params.termId !== 'string') {
      throw new PierError('invalid_request', '缺少有效的终端 ID。', 400);
    }
    if (!params.ownerId || typeof params.ownerId !== 'string') {
      throw new PierError('invalid_request', '缺少有效的终端所有者标识。', 400);
    }
    if (this.ptys.has(params.termId)) {
      throw new PierError('terminal_exists', '终端会话标识已存在。', 409);
    }

    let ownerRunning = 0;
    let totalRunning = 0;
    for (const existing of this.ptys.values()) {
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

    const resolvedCwd = await this.validateCwd(params.cwd, params.sessionCwd);
    let requestedShell = this.configuredShell;
    if (params.shell?.trim()) {
      const candidate = params.shell.trim();
      if (
        candidate.includes('\0') ||
        (process.platform !== 'win32' && !isExecutableShell(candidate))
      ) {
        throw new PierError('invalid_shell', `指定的 Shell 不可执行：${candidate}`, 400);
      }
      requestedShell = candidate;
    }

    const cols = clampCols(params.cols);
    const rows = clampRows(params.rows);
    const pty = spawnPortablePty({
      cwd: resolvedCwd,
      cols,
      rows,
      shell: requestedShell,
      backend: this.ptyBackend,
    });

    const now = Date.now();
    const iso = new Date(now).toISOString();
    const fallbackTitle = basename(resolvedCwd) || resolvedCwd;
    const term: NodeManagedPty = {
      id: params.termId,
      ownerId: params.ownerId,
      sessionId: params.sessionId,
      cwd: resolvedCwd,
      shell: pty.shell,
      title: (params.title?.trim() || fallbackTitle).slice(0, terminalLimits.maxTitleChars),
      backend: pty.backend,
      cols,
      rows,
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
      streams: new Set(),
    };

    this.ptys.set(term.id, term);

    pty.onRawData((chunk) => {
      if (!this.ptys.has(term.id)) return;
      this.touch(term);
      const copy = Buffer.from(chunk);
      const item: ScrollbackChunk = { seq: ++term.seq, bytes: copy };
      term.scrollback.push(item);
      term.scrollbackBytes += copy.byteLength;
      while (term.scrollbackBytes > this.maxScrollbackBytes && term.scrollback.length > 1) {
        const dropped = term.scrollback.shift()!;
        term.scrollbackBytes -= dropped.bytes.byteLength;
      }
      for (const sub of [...term.streams]) {
        sub.sendBytes(copy);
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
      const shouldRemove = [...term.streams].some((s) => s.closeOnDisconnect);
      for (const sub of [...term.streams]) {
        sub.sendControl('exit', exitPayload as unknown as Record<string, unknown>);
        const closer = setTimeout(() => sub.close(1000, 'terminal exited'), 30);
        closer.unref();
      }
      term.streams.clear();
      if (shouldRemove) {
        const remover = setTimeout(() => {
          if (this.ptys.get(term.id) === term) this.ptys.delete(term.id);
        }, 60);
        remover.unref();
      }
    });

    return this.toInfo(term);
  }

  getPty(params: NodeGetPtyParams): { terminal: TerminalSessionInfo } {
    const term = this.ptys.get(params?.termId);
    if (!term) {
      throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
    }
    return { terminal: this.toInfo(term) };
  }

  listPtys(params: NodeListPtysParams = {}): { terminals: TerminalSessionInfo[] } {
    const includeExited = params.includeExited !== false;
    const out: TerminalSessionInfo[] = [];
    for (const term of this.ptys.values()) {
      if (params.ownerId && term.ownerId !== params.ownerId) continue;
      if (params.sessionId && term.sessionId !== params.sessionId) continue;
      if (!includeExited && term.status !== 'running') continue;
      out.push(this.toInfo(term));
    }
    out.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    return { terminals: out };
  }

  writePty(params: NodeWritePtyParams): { ok: true; bytes: number } {
    const term = this.ptys.get(params?.termId);
    if (!term) {
      throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
    }
    if (term.status !== 'running') {
      throw new PierError('terminal_exited', '终端会话已退出，无法继续输入。', 409);
    }
    if (typeof params.data !== 'string' || !params.data.length) {
      throw new PierError('invalid_request', '输入数据无效。', 400);
    }
    const bytes = Buffer.byteLength(params.data, 'utf8');
    if (bytes > terminalLimits.maxInputBytes) {
      throw new PierError('invalid_request', '单次输入内容过长。', 400);
    }
    this.touch(term);
    term.pty.write(params.data);
    return { ok: true, bytes };
  }

  resizePty(params: NodeResizePtyParams): { ok: true; cols: number; rows: number } {
    const term = this.ptys.get(params?.termId);
    if (!term) {
      throw new PierError('terminal_not_found', '终端会话不存在或已关闭。', 404);
    }
    if (term.status !== 'running') {
      throw new PierError('terminal_exited', '终端会话已退出，无法调整尺寸。', 409);
    }
    term.cols = clampCols(params.cols);
    term.rows = clampRows(params.rows);
    this.touch(term);
    term.pty.resize(term.cols, term.rows);
    const payload = { cols: term.cols, rows: term.rows };
    for (const sub of [...term.streams]) {
      sub.sendControl('resize', payload);
    }
    return { ok: true, ...payload };
  }

  async closePty(params: NodeClosePtyParams): Promise<{ closed: boolean; termId: string }> {
    const termId = params?.termId;
    if (!termId) return { closed: false, termId: '' };
    const term = this.ptys.get(termId);
    if (!term) return { closed: false, termId };
    this.ptys.delete(termId);
    for (const sub of [...term.streams]) {
      sub.close(1000, 'terminal closed');
    }
    term.streams.clear();
    const task = term.pty.close();
    this.pendingCloses.add(task);
    try {
      await task;
    } finally {
      this.pendingCloses.delete(task);
    }
    return { closed: true, termId };
  }

  attachDeviceStream(
    stream: PierDeviceStream,
    params: Readonly<Record<string, unknown>>,
    signal: AbortSignal,
  ): void {
    const termId = typeof params.termId === 'string' ? params.termId.trim() : '';
    const afterSeq =
      typeof params.afterSeq === 'number' && Number.isFinite(params.afterSeq) && params.afterSeq > 0
        ? Math.floor(params.afterSeq)
        : 0;
    const replay = params.replay !== false;
    const closeOnDisconnect = params.closeOnDisconnect !== false;

    const term = termId ? this.ptys.get(termId) : undefined;
    if (!term) {
      try {
        stream.sendControl({
          type: 'error',
          payload: { code: 'terminal_not_found', message: '终端会话不存在或已关闭。' },
        });
      } catch {
        /* ignore */
      }
      const closer = setTimeout(() => stream.close(4004, 'terminal_not_found'), 30);
      closer.unref();
      return;
    }

    this.touch(term);
    let detached = false;

    const attached: AttachedStream = {
      stream,
      closeOnDisconnect,
      backpressured: false,
      sendBytes(bytes: Buffer) {
        if (detached || stream.closed) return;
        try {
          const ok = stream.send(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
          if (!ok && !attached.backpressured) {
            attached.backpressured = true;
            selfSyncFlow();
          }
        } catch {
          cleanup(true);
        }
      },
      sendControl(type: string, payload?: Record<string, unknown>) {
        if (detached || stream.closed) return;
        try {
          stream.sendControl({ type, ...(payload !== undefined && { payload }) });
        } catch {
          cleanup(true);
        }
      },
      close(code = 1000, reason = 'closed') {
        if (detached) return;
        detached = true;
        term.streams.delete(attached);
        selfSyncFlow();
        if (!stream.closed) stream.close(code, reason);
      },
    };

    const selfSyncFlow = () => {
      this.syncPtyFlowControl(term);
    };

    const cleanup = (fromPeerDisconnect: boolean) => {
      if (detached) return;
      detached = true;
      term.streams.delete(attached);
      selfSyncFlow();
      if (!stream.closed) {
        stream.close(1000, 'stream closed');
      }
      if (fromPeerDisconnect && closeOnDisconnect && this.ptys.has(term.id)) {
        void this.closePty({ termId: term.id });
      }
    };

    const readyPayload: TerminalReadyEvent = {
      termId: term.id,
      deviceId: this.host.deviceId,
      deviceName: this.host.deviceName,
      status: term.status,
      cwd: term.cwd,
      shell: term.shell,
      cols: term.cols,
      rows: term.rows,
      backend: term.backend,
      seq: term.seq,
      exitCode: term.exitCode,
      signal: term.signal,
    };
    attached.sendControl('ready', readyPayload as unknown as Record<string, unknown>);

    if (replay) {
      for (const chunk of term.scrollback) {
        if (chunk.seq > afterSeq) {
          attached.sendBytes(chunk.bytes);
        }
      }
    }

    if (term.status === 'exited') {
      const exitPayload: TerminalExitEvent = {
        termId: term.id,
        exitCode: term.exitCode,
        signal: term.signal,
        exitedAt: term.exitedAt ?? new Date().toISOString(),
      };
      attached.sendControl('exit', exitPayload as unknown as Record<string, unknown>);
      const closer = setTimeout(() => attached.close(1000, 'terminal exited'), 30);
      closer.unref();
      return;
    }

    term.streams.add(attached);

    stream.onBackpressure((paused) => {
      if (detached) return;
      attached.backpressured = paused;
      selfSyncFlow();
    });

    stream.onDrain(() => {
      if (detached) return;
      if (attached.backpressured) {
        attached.backpressured = false;
        selfSyncFlow();
      }
    });

    stream.onData((data) => {
      if (detached || term.status !== 'running') return;
      const bytes = typeof data === 'string' ? Buffer.byteLength(data, 'utf8') : data.byteLength;
      if (bytes === 0 || bytes > terminalLimits.maxInputBytes) return;
      this.touch(term);
      term.pty.write(data);
    });

    stream.onControl((msg) => {
      if (detached) return;
      if (msg.type === 'resize') {
        const cols = typeof msg.payload?.cols === 'number' ? msg.payload.cols : undefined;
        const rows = typeof msg.payload?.rows === 'number' ? msg.payload.rows : undefined;
        if (cols !== undefined && rows !== undefined && term.status === 'running') {
          this.resizePty({ termId: term.id, cols, rows });
        }
      } else if (msg.type === 'signal') {
        const sig = msg.payload?.signal;
        if (isValidSignal(sig) && term.status === 'running') {
          this.touch(term);
          term.pty.signal(sig);
        }
      } else if (msg.type === 'ping') {
        const ts = typeof msg.payload?.ts === 'number' ? msg.payload.ts : Date.now();
        attached.sendControl('pong', { ts });
      } else if (msg.type === 'close') {
        void this.closePty({ termId: term.id });
      }
    });

    stream.onClose(() => {
      cleanup(true);
    });

    if (signal.aborted) {
      cleanup(true);
    } else {
      signal.addEventListener('abort', () => cleanup(true), { once: true });
    }
  }

  private async reapIdle() {
    const now = Date.now();
    const staleIds: string[] = [];
    for (const term of this.ptys.values()) {
      if (now - term.lastActivityMs > this.idleTimeoutMs) {
        staleIds.push(term.id);
      }
    }
    for (const termId of staleIds) {
      this.host.log('info', 'pier.terminal.node.reap_idle', {
        deviceId: this.host.deviceId,
        termId,
      });
      await this.closePty({ termId });
    }
  }

  async closeAll(): Promise<void> {
    this.closed = true;
    clearInterval(this.reaperTimer);
    const ids = [...this.ptys.keys()];
    await Promise.all([
      ...ids.map((termId) => this.closePty({ termId })),
      ...[...this.pendingCloses],
    ]);
  }
}

export function registerTerminalNode(
  host: PierNodePluginHost,
  options: TerminalPluginOptions = {},
): { close(): Promise<void> } {
  const manager = new NodeTerminalManager(host, options);

  host.registerMethod('listShells', () => manager.listShells());
  host.registerMethod<NodeCreatePtyParams, TerminalSessionInfo>('createPty', (params) =>
    manager.createPty(params),
  );
  host.registerMethod<NodeResizePtyParams, { ok: true; cols: number; rows: number }>(
    'resizePty',
    (params) => manager.resizePty(params),
  );
  host.registerMethod<NodeClosePtyParams, { closed: boolean; termId: string }>(
    'closePty',
    (params) => manager.closePty(params),
  );
  host.registerMethod<NodeWritePtyParams, { ok: true; bytes: number }>('writePty', (params) =>
    manager.writePty(params),
  );
  host.registerMethod<NodeGetPtyParams, { terminal: TerminalSessionInfo }>('getPty', (params) =>
    manager.getPty(params),
  );
  host.registerMethod<NodeListPtysParams, { terminals: TerminalSessionInfo[] }>(
    'listPtys',
    (params) => manager.listPtys(params ?? {}),
  );

  host.registerStreamHandler(TERMINAL_STREAM_TYPE, (stream, ctx) => {
    manager.attachDeviceStream(stream, ctx.params, ctx.signal);
  });

  return {
    close() {
      return manager.closeAll();
    },
  };
}
