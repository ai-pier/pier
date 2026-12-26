import { readFileSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { join } from 'node:path';

export interface BackgroundDaemonPaths {
  pidFile: string;
  logFile: string;
}

export interface DaemonOptions {
  stateDir: string;
  port: number;
  host?: string;
  timeoutMs?: number;
}

// Strict RFC 4122/9562 UUID (version 1-8, variant 8/9/a/b) aligned with Zod z.uuid().
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function daemonPaths(stateDir: string): BackgroundDaemonPaths {
  return {
    pidFile: join(stateDir, 'daemon.pid'),
    logFile: join(stateDir, 'daemon.log'),
  };
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
  if (process.platform === 'linux') {
    try {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      const state = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[0];
      if (state === 'Z' || state === 'X') return false;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ESRCH') return false;
      throw error;
    }
  }
  return true;
}

export function parseDaemonRecord(
  stateDir: string,
  allowSelf = false,
): { pid: number; shutdownKey?: string } | undefined {
  const { pidFile } = daemonPaths(stateDir);
  let raw: string;
  try {
    raw = readFileSync(pidFile, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let record: { pid: number; shutdownKey?: string };
  if (process.platform === 'win32') {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') {
      throw new Error(`无效的 Pier 后台进程 PID 文件：${pidFile}`);
    }
    const { pid, shutdownKey } = parsed as { pid?: unknown; shutdownKey?: unknown };
    if (
      typeof pid !== 'number' ||
      !Number.isInteger(pid) ||
      pid < 2 ||
      pid > 0x7fffffff ||
      typeof shutdownKey !== 'string' ||
      !UUID_PATTERN.test(shutdownKey)
    ) {
      throw new Error(`无效的 Pier 后台进程 PID 文件：${pidFile}`);
    }
    record = { pid, shutdownKey };
  } else {
    record = { pid: Number(raw) };
  }
  const { pid } = record;
  if (
    !Number.isSafeInteger(pid) ||
    pid <= 1 ||
    pid > 0x7fffffff ||
    (!allowSelf && pid === process.pid)
  )
    throw new Error(`无效的 Pier 后台进程 PID 文件：${pidFile}`);
  return record;
}

export function readLiveDaemonPid(stateDir: string): number | undefined {
  const record = parseDaemonRecord(stateDir);
  return record && isProcessAlive(record.pid) ? record.pid : undefined;
}

export const DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS = 5_000;

export function isLocalDaemonReachable(
  port: number,
  timeoutMs = DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  const effectiveTimeoutMs = Number.isFinite(timeoutMs)
    ? Math.max(1, Math.trunc(timeoutMs))
    : DEFAULT_LOCAL_DAEMON_PROBE_TIMEOUT_MS;
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const req = httpGet(
      {
        host: '127.0.0.1',
        port,
        path: '/api/access/password/status',
        timeout: effectiveTimeoutMs,
      },
      (res) => {
        res.resume();
        finish(res.statusCode === 200);
      },
    );
    req.on('timeout', () => {
      req.destroy();
      finish(false);
    });
    req.on('error', () => finish(false));
  });
}
