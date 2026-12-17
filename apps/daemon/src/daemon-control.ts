import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { requestWindowsShutdown, windowsDaemon } from './windows-shutdown.ts';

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
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

function liveDaemon(stateDir: string): { pid: number; shutdownKey?: string } | undefined {
  const { pidFile } = daemonPaths(stateDir);
  let raw: string;
  try {
    raw = readFileSync(pidFile, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  const record =
    process.platform === 'win32' ? windowsDaemon.parse(JSON.parse(raw)) : { pid: Number(raw) };
  const { pid } = record;
  if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 0x7fffffff || pid === process.pid)
    throw new Error(`无效的 Pier 后台进程 PID 文件：${pidFile}`);
  return isProcessAlive(pid) ? record : undefined;
}

export function readLiveDaemonPid(stateDir: string): number | undefined {
  return liveDaemon(stateDir)?.pid;
}

export async function isLocalDaemonReachable(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/access/password/status`, {
      signal: AbortSignal.timeout(1500),
    });
    await res.body?.cancel();
    return res.ok;
  } catch {
    return false;
  }
}

export function prepareDaemonDirectory(stateDir: string) {
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') chmodSync(stateDir, 0o700);
}

// Like the journal's session locks, the kernel releases this SQLite transaction even
// on process death. Never unlink the database: contenders must lock the same inode.
async function withDaemonControl<T>(stateDir: string, operation: () => Promise<T>): Promise<T> {
  prepareDaemonDirectory(stateDir);
  const control = new DatabaseSync(join(stateDir, 'daemon-control.sqlite'), { timeout: 0 });
  try {
    try {
      control.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (error instanceof Error && 'errcode' in error && error.errcode === 5)
        throw new Error('另一个 Pier 后台进程操作正在执行。', { cause: error });
      throw error;
    }
    return await operation();
  } finally {
    control.close();
  }
}

async function stopManagedProcess(stateDir: string): Promise<{ stopped: boolean; pid?: number }> {
  const { pidFile } = daemonPaths(stateDir);
  const daemon = liveDaemon(stateDir);
  if (!daemon) {
    rmSync(pidFile, { force: true });
    return { stopped: false };
  }
  const { pid, shutdownKey } = daemon;
  if (shutdownKey) {
    await requestWindowsShutdown(shutdownKey);
  } else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const deadline = Date.now() + 5000;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline)
      throw new Error(`等待 Pier 后台进程 ${pid} 退出超时，保留 PID 文件：${pidFile}`);
    await delay(100);
  }
  rmSync(pidFile, { force: true });
  return { stopped: true, pid };
}

export function stopBackgroundDaemon(stateDir: string, beforeStop?: () => Promise<void>) {
  return withDaemonControl(stateDir, async () => {
    await beforeStop?.();
    return stopManagedProcess(stateDir);
  });
}

async function waitForReady(child: ChildProcess, options: DaemonOptions, logFile: string) {
  const controller = new AbortController();
  const signal = AbortSignal.any([
    controller.signal,
    AbortSignal.timeout(options.timeoutMs ?? 15_000),
  ]);
  try {
    const [ready]: unknown[] = await Promise.race([
      once(child, 'message', { signal }),
      once(child, 'exit', { signal }).then(() => {
        const tail = readFileSync(logFile, 'utf8').trim().split('\n').slice(-4).join('\n');
        throw new Error(`Pier 后台进程启动后提前退出（日志：${logFile}）\n${tail}`);
      }),
    ]);
    if (!ready || typeof ready !== 'object' || !('type' in ready) || ready.type !== 'pier.ready')
      throw new Error('未收到 Pier 服务就绪确认。');
    return ready;
  } catch (error) {
    if (signal.aborted)
      throw new Error(`等待 Pier 后台进程监听端口 ${options.port} 超时，请查看日志：${logFile}`);
    throw error;
  } finally {
    controller.abort();
  }
}

async function waitForPort({ port, host = '127.0.0.1' }: DaemonOptions, releasing: boolean) {
  // A retiring daemon can pass its listener to another process. Only a bind to
  // the configured address proves it has been released, not a failed HTTP GET.
  const deadline = Date.now() + 5000;
  for (;;) {
    const probe = createServer((socket) => socket.destroy());
    try {
      probe.listen({ host, port, exclusive: true });
      await once(probe, 'listening');
      probe.close();
      await once(probe, 'close');
      return;
    } catch (error) {
      if (
        !releasing ||
        (error as NodeJS.ErrnoException).code !== 'EADDRINUSE' ||
        Date.now() >= deadline
      )
        throw error;
      await delay(100);
    }
  }
}

async function launchDaemon(entryScript: string, options: DaemonOptions) {
  const { stateDir, port } = options;
  const { pidFile, logFile } = daemonPaths(stateDir);
  const logFd = openSync(logFile, 'a', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [entryScript, 'serve'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd, 'ipc'],
      env: {
        ...process.env,
        PIER_PORT: String(port),
        PIER_STATE_DIR: stateDir,
      },
    });
  } finally {
    closeSync(logFd);
  }

  const temporary = pidFile + '.tmp';
  try {
    const ready = await waitForReady(child, options, logFile);
    if (!child.pid) throw new Error('未能启动 Pier 后台守护进程。');
    child.disconnect();
    const record =
      process.platform === 'win32' ? windowsDaemon.parse({ ...ready, pid: child.pid }) : child.pid;
    writeFileSync(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
    renameSync(temporary, pidFile);
    child.unref();
    return { started: true, pid: child.pid, port, logFile };
  } catch (error) {
    if (child.pid && child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await once(child, 'exit');
    }
    rmSync(temporary, { force: true });
    throw error;
  }
}

export function ensureBackgroundDaemon(entryScript: string, options: DaemonOptions) {
  const { stateDir, port } = options;
  return withDaemonControl(stateDir, async () => {
    const pid = readLiveDaemonPid(stateDir);
    if (await isLocalDaemonReachable(port))
      return { started: false, pid, port, logFile: daemonPaths(stateDir).logFile };
    if (pid) throw new Error(`Pier 后台进程 ${pid} 仍在运行，但端口 ${port} 未就绪。`);
    rmSync(daemonPaths(stateDir).pidFile, { force: true });
    await waitForPort(options, false);
    return launchDaemon(entryScript, options);
  });
}

// Called only by the detached executor, which owns the entire transition.
export function replaceBackgroundDaemon(entryScript: string, options: DaemonOptions) {
  const { stateDir, port } = options;
  return withDaemonControl(stateDir, async () => {
    const { stopped } = await stopManagedProcess(stateDir);
    if (!stopped && (await isLocalDaemonReachable(port)))
      throw new Error(
        `端口 ${port} 上仍有非后台托管的 Pier 进程在运行，请手动重启该进程（例如 Ctrl+C 后重新执行 pier serve）。`,
      );
    await waitForPort(options, stopped);
    return launchDaemon(entryScript, options);
  });
}
