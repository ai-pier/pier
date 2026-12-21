import { managedOwner, recordDaemonOwner } from './daemon-owner.ts';
import { spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { requestWindowsShutdown, windowsDaemon } from './windows-shutdown.ts';
import { buildDaemonLaunchEnv } from './daemon-env.ts';
import { DEFAULT_MAX_LOG_BYTES, DEFAULT_MAX_LOG_FILES, rotateLogFiles } from './rotating-log.ts';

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

/** Rotate a pre-existing oversized daemon log before handing the fd to a new process. */
export function rotateOversizedLog(
  logFile: string,
  maxBytes: number = DEFAULT_MAX_LOG_BYTES,
  maxFiles: number = DEFAULT_MAX_LOG_FILES,
): void {
  try {
    if (!existsSync(logFile) || statSync(logFile).size < maxBytes) return;
    rotateLogFiles(logFile, maxFiles);
  } catch {
    // Rotation must never block daemon startup; the in-process sink retries size bounds.
  }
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
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw error;
    }
  }
  return true;
}

function daemonRecord(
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
  const record =
    process.platform === 'win32' ? windowsDaemon.parse(JSON.parse(raw)) : { pid: Number(raw) };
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

function liveDaemon(stateDir: string) {
  const record = daemonRecord(stateDir);
  return record && isProcessAlive(record.pid) ? record : undefined;
}

export function managedDaemon(stateDir: string) {
  const record = liveDaemon(stateDir);
  if (!record) return;
  const owner = managedOwner(stateDir, record.pid, record.shutdownKey);
  if (!owner) throw new Error('无法确认托管身份，拒绝替换进程 ' + record.pid);
  return owner;
}

export function currentManagedDaemon(stateDir: string) {
  const record = daemonRecord(stateDir, true);
  if (record?.pid !== process.pid) return;
  return managedOwner(stateDir, record.pid, record.shutdownKey, { adoptLegacy: false });
}

export function readLiveDaemonPid(stateDir: string): number | undefined {
  return liveDaemon(stateDir)?.pid;
}

export async function isLocalDaemonReachable(port: number): Promise<boolean> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/access/password/status`, {
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
    });
    await res.body?.cancel();
    return res.status === 200;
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
export async function withDaemonControl<T>(
  stateDir: string,
  operation: () => Promise<T>,
): Promise<T> {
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

export async function stopManagedProcess(
  stateDir: string,
): Promise<{ stopped: boolean; pid?: number }> {
  const { pidFile } = daemonPaths(stateDir);
  const daemon = liveDaemon(stateDir);
  if (!daemon) {
    rmSync(pidFile, { force: true });
    rmSync(join(stateDir, 'daemon-owner.json'), { force: true });
    return { stopped: false };
  }
  const { pid, shutdownKey } = daemon;
  const owner = managedOwner(stateDir, pid, shutdownKey);
  if (!owner && isProcessAlive(pid)) throw new Error('无法确认托管身份，拒绝终止进程 ' + pid);
  if (owner && shutdownKey) {
    try {
      await requestWindowsShutdown(shutdownKey);
    } catch (error) {
      // A hung event loop cannot acknowledge the pipe. Only a matching
      // persisted launch identity may proceed to the forced stop below.
      if (isProcessAlive(pid)) {
        if (!owner.shutdownHash) throw error;
        console.warn(
          'pier.shutdown.unacknowledged',
          pid,
          error instanceof Error ? error.name : 'unknown',
        );
      }
    }
  } else if (owner) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
    }
  }
  const exited = async (ms: number) => {
    const deadline = Date.now() + ms;
    while (isProcessAlive(pid)) {
      if (Date.now() >= deadline) return false;
      await delay(100);
    }
    return true;
  };
  if (!(await exited(9000))) {
    const live = liveDaemon(stateDir);
    const current =
      live?.pid === pid && live.shutdownKey === shutdownKey && owner
        ? managedOwner(stateDir, pid, shutdownKey)
        : undefined;
    if (isProcessAlive(pid)) {
      if (!current || !owner || current.started !== owner.started || current.entry !== owner.entry)
        throw new Error(
          `等待 Pier 后台进程 ${pid} 退出超时，无法确认托管身份，保留 PID 文件：${pidFile}`,
        );
      // Node maps SIGKILL to TerminateProcess on Windows.
      try {
        process.kill(pid, 'SIGKILL');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      console.warn('pier.shutdown.forced', pid);
      if (!(await exited(3000))) throw new Error('强制终止 Pier 后台进程超时：' + pid);
    }
  }
  const recorded = daemonRecord(stateDir);
  if (recorded?.pid !== pid || recorded.shutdownKey !== shutdownKey)
    throw new Error('Pier 后台进程所有权发生变化');
  rmSync(pidFile, { force: true });
  rmSync(join(stateDir, 'daemon-owner.json'), { force: true });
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
    return {
      shutdownKey: 'shutdownKey' in ready ? ready.shutdownKey : undefined,
      version: 'version' in ready && typeof ready.version === 'string' ? ready.version : undefined,
      pluginIssues:
        'pluginIssues' in ready && typeof ready.pluginIssues === 'number' ? ready.pluginIssues : 0,
    };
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
  rotateOversizedLog(logFile);
  const logFd = openSync(logFile, 'a', 0o600);
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [resolve(entryScript), 'serve'], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', logFd, logFd, 'ipc'],
      env: {
        ...buildDaemonLaunchEnv(process.env, stateDir),
        PIER_PORT: String(port),
        PIER_STATE_DIR: stateDir,
        PIER_LOG_FILE: logFile,
      },
    });
  } finally {
    closeSync(logFd);
  }

  const temporary = pidFile + '.tmp';
  try {
    const ready = await waitForReady(child, options, logFile);
    if (!child.pid) throw new Error('未能启动 Pier 后台守护进程。');
    const record =
      process.platform === 'win32'
        ? windowsDaemon.parse({ pid: child.pid, shutdownKey: ready.shutdownKey })
        : child.pid;
    recordDaemonOwner(
      stateDir,
      child.pid,
      entryScript,
      ready.version,
      typeof record === 'number' ? undefined : record.shutdownKey,
    );
    child.disconnect();
    writeFileSync(temporary, JSON.stringify(record) + '\n', { mode: 0o600 });
    renameSync(temporary, pidFile);
    child.unref();
    return {
      started: true,
      pid: child.pid,
      port,
      logFile,
      version: ready.version,
      pluginIssues: ready.pluginIssues,
    };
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
    const { started, pid: childPid, logFile } = await launchDaemon(entryScript, options);
    return { started, pid: childPid, port, logFile };
  });
}

// Caller holds daemon-control.sqlite through installation, verification and recovery.
export async function startManagedProcess(
  entryScript: string,
  options: DaemonOptions,
  releasing: boolean,
) {
  const { port } = options;
  if (!releasing && (await isLocalDaemonReachable(port)))
    throw new Error(`端口 ${port} 上仍有非后台托管的 Pier 进程在运行，请手动重启该进程。`);
  await waitForPort(options, releasing);
  return launchDaemon(entryScript, options);
}
