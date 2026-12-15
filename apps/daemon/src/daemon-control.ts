import { spawn } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export interface BackgroundDaemonPaths {
  pidFile: string;
  logFile: string;
}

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
    return true;
  } catch {
    return false;
  }
}

export function readLiveDaemonPid(stateDir: string): number | undefined {
  const { pidFile } = daemonPaths(stateDir);
  if (!existsSync(pidFile)) return undefined;
  try {
    const raw = readFileSync(pidFile, 'utf8').trim();
    const pid = Number(raw);
    if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) return pid;
  } catch {
    /* ignore unreadable pid file */
  }
  return undefined;
}

export async function isLocalDaemonReachable(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/access/password/status`, {
      signal: AbortSignal.timeout(1500),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function ensureBackgroundDaemon(
  entryScript: string,
  options: { stateDir: string; port: number; timeoutMs?: number },
): Promise<{ started: boolean; pid?: number; port: number; logFile: string }> {
  mkdirSync(options.stateDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(options.stateDir, 0o700);
  } catch {
    /* let serve validate ownership/permissions if chmod is disallowed */
  }
  const { pidFile, logFile } = daemonPaths(options.stateDir);
  if (await isLocalDaemonReachable(options.port)) {
    return {
      started: false,
      pid: readLiveDaemonPid(options.stateDir),
      port: options.port,
      logFile,
    };
  }
  const logFd = openSync(logFile, 'a', 0o600);
  let childPid: number | undefined;
  try {
    const child = spawn(process.execPath, [entryScript, 'serve'], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: {
        ...process.env,
        PIER_PORT: String(options.port),
        PIER_STATE_DIR: options.stateDir,
      },
    });
    childPid = child.pid;
    child.unref();
  } finally {
    closeSync(logFd);
  }
  if (!childPid) {
    throw new Error('未能启动 Pier 后台守护进程。');
  }
  writeFileSync(pidFile, `${childPid}\n`, { mode: 0o600 });
  const deadline = Date.now() + (options.timeoutMs ?? 15_000);
  while (Date.now() < deadline) {
    if (await isLocalDaemonReachable(options.port)) {
      return { started: true, pid: childPid, port: options.port, logFile };
    }
    if (!isProcessAlive(childPid)) {
      rmSync(pidFile, { force: true });
      let reason = '';
      try {
        const tail = readFileSync(logFile, 'utf8').trim().split('\n').slice(-4).join('\n');
        if (tail) reason = `\n${tail}`;
      } catch {
        /* ignore unreadable log */
      }
      throw new Error(`Pier 后台进程启动后提前退出（日志：${logFile}）${reason}`);
    }
    await delay(100);
  }
  throw new Error(`等待 Pier 后台进程监听端口 ${options.port} 超时，请查看日志：${logFile}`);
}

export async function stopBackgroundDaemon(
  stateDir: string,
): Promise<{ stopped: boolean; pid?: number }> {
  const { pidFile } = daemonPaths(stateDir);
  const pid = readLiveDaemonPid(stateDir);
  if (!pid) {
    rmSync(pidFile, { force: true });
    return { stopped: false };
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    rmSync(pidFile, { force: true });
    return { stopped: false, pid };
  }
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isProcessAlive(pid)) {
    await delay(100);
  }
  rmSync(pidFile, { force: true });
  return { stopped: !isProcessAlive(pid), pid };
}
