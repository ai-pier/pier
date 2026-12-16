export type TerminalBackend = 'python-pty' | 'script-pty' | 'pipe';

export type TerminalStatus = 'running' | 'exited';

export type TerminalSignal = 'SIGINT' | 'SIGTERM' | 'SIGKILL';

export const TERMINAL_STREAM_TYPE = 'terminal-pty';
export const TERMINAL_WS_PATH = '/api/plugins/terminal/ws';

export const terminalLimits = {
  minCols: 20,
  maxCols: 400,
  defaultCols: 100,
  minRows: 5,
  maxRows: 200,
  defaultRows: 28,
  maxTitleChars: 120,
  maxInputBytes: 65_536,
  defaultMaxSessionsPerUser: 4,
  defaultMaxTotalSessions: 32,
  defaultIdleTimeoutMs: 30 * 60 * 1000,
  defaultScrollbackBytes: 256 * 1024,
  defaultStreamTokenTtlMs: 15 * 60 * 1000,
  defaultWsTicketTtlMs: 30_000,
} as const;

export interface TerminalShellInfo {
  path: string;
  name: string;
  isDefault: boolean;
}

export interface TerminalShellsResponse {
  deviceId: string;
  deviceName: string;
  platform: string;
  backend: TerminalBackend;
  defaultShell: string;
  defaultCwd: string;
  shells: TerminalShellInfo[];
}

export interface TerminalDeviceInfo {
  id: string;
  name: string;
  role: 'hub' | 'node';
  local: boolean;
  online: boolean;
  platform?: string;
  hasTerminalPlugin: boolean;
  methods: readonly string[];
  streams: readonly string[];
}

export interface TerminalSessionInfo {
  id: string;
  ownerId: string;
  deviceId?: string;
  deviceName?: string;
  sessionId?: string;
  cwd: string;
  shell?: string;
  title: string;
  status: TerminalStatus;
  backend: TerminalBackend;
  cols: number;
  rows: number;
  pid?: number;
  createdAt: string;
  lastActivityAt: string;
  exitCode: number | null;
  signal: string | null;
  exitedAt?: string;
}

export interface CreateTerminalInput {
  deviceId?: string;
  sessionId?: string;
  cwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  reuse?: boolean;
  title?: string;
  ownerId?: string;
}

export interface CreateTerminalResponse {
  terminal: TerminalSessionInfo;
  reused: boolean;
  streamToken: string;
  streamExpiresAt: string;
  wsTicket?: string;
  wsExpiresAt?: string;
  wsPath?: string;
}

export interface TerminalStreamTokenResponse {
  termId: string;
  streamToken: string;
  streamExpiresAt: string;
}

export interface TerminalWsTicketResponse {
  termId: string;
  deviceId: string;
  ticket: string;
  expiresAt: string;
  ttlMs: number;
  wsPath: string;
}

export interface TerminalChunkEvent {
  seq: number;
  data: string;
  ts: string;
}

export interface TerminalReadyEvent {
  termId: string;
  deviceId?: string;
  deviceName?: string;
  status: TerminalStatus;
  cwd: string;
  shell?: string;
  cols: number;
  rows: number;
  backend: TerminalBackend;
  seq: number;
  exitCode: number | null;
  signal: string | null;
}

export interface TerminalResizeEvent {
  cols: number;
  rows: number;
}

export interface TerminalExitEvent {
  termId: string;
  exitCode: number | null;
  signal: string | null;
  exitedAt: string;
}

export type TerminalWsClientControlMessage =
  | { type: 'input'; data: string }
  | { type: 'resize'; cols: number; rows: number }
  | { type: 'signal'; signal: TerminalSignal }
  | { type: 'ping'; ts?: number }
  | { type: 'close' };

export type TerminalWsServerControlMessage =
  | ({ type: 'ready' } & TerminalReadyEvent)
  | ({ type: 'resize' } & TerminalResizeEvent)
  | ({ type: 'exit' } & TerminalExitEvent)
  | { type: 'pong'; ts: number }
  | { type: 'error'; code: string; message: string };

export interface NodeCreatePtyParams {
  termId: string;
  ownerId: string;
  sessionId?: string;
  cwd?: string;
  sessionCwd?: string;
  shell?: string;
  cols?: number;
  rows?: number;
  title?: string;
}

export interface NodeResizePtyParams {
  termId: string;
  cols: number;
  rows: number;
}

export interface NodeWritePtyParams {
  termId: string;
  data: string;
}

export interface NodeClosePtyParams {
  termId: string;
}

export interface NodeGetPtyParams {
  termId: string;
}

export interface NodeListPtysParams {
  ownerId?: string;
  sessionId?: string;
  includeExited?: boolean;
}

export interface TerminalPluginOptions {
  /** Maximum concurrent running terminals per owner (default: 4). */
  maxSessionsPerUser?: number;
  /** Maximum total concurrent running terminals across the server/node (default: 32). */
  maxTotalSessions?: number;
  /** Idle timeout in ms before inactive running terminals are automatically reclaimed (default: 30m). */
  idleTimeoutMs?: number;
  /** Max UTF-8 scrollback buffer kept per terminal for replay (default: 256 KiB). */
  maxScrollbackBytes?: number;
  /** Optional explicit directory allowlist for terminal `cwd` (normalized via realpath). */
  allowedRoots?: readonly string[];
  /** Override shell binary for spawned terminals (defaults to `$SHELL` or `/bin/bash` / `/bin/sh`). */
  shell?: string;
  /** Override PTY backend detection (`auto` prefers zero-compile `python3` PTY, then `script`, then interactive pipe). */
  ptyBackend?: 'auto' | TerminalBackend;
  /** Short-lived SSE stream capability token TTL in ms (default: 15m). */
  streamTokenTtlMs?: number;
}

export function clampCols(cols?: number): number {
  if (typeof cols !== 'number' || !Number.isFinite(cols)) return terminalLimits.defaultCols;
  return Math.max(terminalLimits.minCols, Math.min(terminalLimits.maxCols, Math.round(cols)));
}

export function clampRows(rows?: number): number {
  if (typeof rows !== 'number' || !Number.isFinite(rows)) return terminalLimits.defaultRows;
  return Math.max(terminalLimits.minRows, Math.min(terminalLimits.maxRows, Math.round(rows)));
}
