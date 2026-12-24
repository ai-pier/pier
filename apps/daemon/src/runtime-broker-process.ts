import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, lstatSync, readFileSync, rmSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { setTimeout as delay } from 'node:timers/promises';
import { PierError } from '@ai-pier/core';
import { isProcessAlive } from './daemon-control.ts';
import {
  BROKER_CONNECT_TIMEOUT_MS,
  BROKER_CONTROL_TIMEOUT_MS,
  BROKER_LAUNCH_TIMEOUT_MS,
  BrokerPeer,
  DEFAULT_STATUS_PROBE_TIMEOUT_MS,
  GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS,
  runtimeBrokerCommand,
  runtimeBrokerPaths,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';

export interface BrokerLaunchOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
  launchTimeoutMs?: number;
  connectTimeoutMs?: number;
}

const RECOVERABLE_SOCKET_ERRNOS = new Set([
  'ENOENT',
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
]);

const BROKER_ALREADY_STARTED_MESSAGE = '运行时托管进程已启动。';
const FORCE_KILL_WAIT_MS = 2_000;

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => Error,
): Promise<T> {
  if (timeoutMs <= 0) return promise;
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(onTimeout()), timeoutMs);
    timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function readBrokerPid(stateDir: string): number | undefined {
  const { metaFile, pidFile } = runtimeBrokerPaths(stateDir);
  try {
    const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as { pid?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return parsed.pid;
    }
  } catch {
    /* Fall back to pidFile when metaFile is absent or truncated. */
  }
  try {
    const raw = Number(readFileSync(pidFile, 'utf8').trim());
    if (Number.isInteger(raw) && raw > 0) return raw;
  } catch {
    /* Absent pidFile. */
  }
  return undefined;
}

async function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await delay(40);
  }
  return true;
}

async function forceTerminateHungBroker(
  stateDir: string,
): Promise<{ stopped: boolean; pid?: number }> {
  const pid = readBrokerPid(stateDir);
  if (!pid || !isProcessAlive(pid)) return { stopped: false };
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return { stopped: false };
  }
  let exited = await waitForPidExit(pid, FORCE_KILL_WAIT_MS);
  if (!exited) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* Process exited right before SIGKILL. */
    }
    exited = await waitForPidExit(pid, 1_000);
  }
  if (!exited) {
    throw new PierError('runtime_unavailable', '无法终止无响应的运行时托管进程。', 503);
  }
  const paths = runtimeBrokerPaths(stateDir);
  for (const file of [paths.pidFile, paths.metaFile, paths.socketPath]) {
    if (existsSync(file)) rmSync(file, { force: true });
  }
  return { stopped: true, pid };
}

/**
 * Spawn the detached runtime broker through the handoff-pipe bootstrap. The
 * intermediate parent exits 0 only after the resident executor has taken over;
 * the returned pipes are released once the ready frame is acknowledged.
 */
export async function launchBroker(entryScript: string, options: BrokerLaunchOptions) {
  const { stateDir, env = process.env, launchTimeoutMs = BROKER_LAUNCH_TIMEOUT_MS } = options;
  const bridge = spawn(process.execPath, [entryScript, runtimeBrokerCommand], {
    detached: true,
    stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    env: { ...env, PIER_STATE_DIR: stateDir },
  });
  const result = bridge.stdio[3];
  const start = bridge.stdio[4];
  if (!(result instanceof Readable) || !(start instanceof Writable))
    throw new Error('无法建立运行时托管交接通道。');
  const reply = text(result);
  try {
    const [code] = await withTimeout(once(bridge, 'exit'), launchTimeoutMs, () => {
      try {
        bridge.kill('SIGKILL');
      } catch {
        /* ignore */
      }
      return new PierError('runtime_timeout', '等待运行时托管交接进程退出超时。', 504);
    });
    if (code !== 0) throw new Error('运行时托管交接失败。');
    // Only start after the intermediate parent is reaped, outside the daemon's process tree.
    start.end('start');
    const message = await withTimeout(
      reply,
      launchTimeoutMs,
      () => new PierError('runtime_timeout', '等待运行时托管就绪确认超时。', 504),
    );
    if (!message) throw new Error('未收到运行时托管就绪确认。');
    const ready = JSON.parse(message) as { pid?: number; error?: string };
    if (ready.error) throw new Error(ready.error);
  } finally {
    // Release both ends of the full-duplex handoff pipes regardless of outcome.
    start.destroy();
    result.destroy();
    void reply.catch(() => undefined);
  }
}

export async function openBrokerSocket(
  stateDir: string,
  options: { connectTimeoutMs?: number } = {},
): Promise<Socket | undefined> {
  const { metaFile } = runtimeBrokerPaths(stateDir);
  let socketPath: string;
  try {
    const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as { socketPath?: unknown };
    if (typeof parsed?.socketPath !== 'string' || !parsed.socketPath) return undefined;
    socketPath = parsed.socketPath;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Missing or truncated/corrupt metaFile means no live reachable broker metadata.
    if (code === 'ENOENT' || error instanceof SyntaxError) return undefined;
    throw error;
  }

  try {
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error('运行时托管套接字权限异常。');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return undefined;
    throw error;
  }

  const timeoutMs = options.connectTimeoutMs ?? BROKER_CONNECT_TIMEOUT_MS;
  const socket = createConnection(socketPath);
  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        socket.off('connect', onConnect);
        socket.off('error', onError);
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
      };
      const onConnect = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };
      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };
      socket.once('connect', onConnect);
      socket.once('error', onError);
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          const timeoutErr = new Error('运行时托管套接字连接超时。') as NodeJS.ErrnoException;
          timeoutErr.code = 'ETIMEDOUT';
          reject(timeoutErr);
        }, timeoutMs);
        timer.unref();
      }
    });
    return socket;
  } catch (error) {
    socket.destroy();
    const code = (error as NodeJS.ErrnoException).code;
    if (code && RECOVERABLE_SOCKET_ERRNOS.has(code)) return undefined;
    throw error;
  }
}

export async function inspectRuntimeBroker(
  stateDir: string,
): Promise<BrokerStatus | { running: false }> {
  const socket = await openBrokerSocket(stateDir);
  if (!socket) return { running: false };
  const peer = new BrokerPeer(socket, async () => {});
  try {
    return await peer.request<BrokerStatus>(
      { method: 'broker.status' },
      { timeoutMs: DEFAULT_STATUS_PROBE_TIMEOUT_MS + 3_000 },
    );
  } finally {
    peer.disconnect();
  }
}

export async function stopRuntimeBroker(stateDir: string, { force = false } = {}) {
  const socket = await openBrokerSocket(stateDir);
  if (!socket) {
    if (force) return forceTerminateHungBroker(stateDir);
    return { stopped: false };
  }
  const peer = new BrokerPeer(socket, async () => {});
  try {
    const timeoutMs = force
      ? BROKER_CONTROL_TIMEOUT_MS
      : GRACEFUL_SHUTDOWN_PROBE_TIMEOUT_MS + BROKER_CONTROL_TIMEOUT_MS;
    return await peer.request<{ stopped: boolean; pid?: number }>(
      {
        method: 'broker.shutdown',
        force,
      },
      { timeoutMs },
    );
  } catch (error) {
    if (force && !(error instanceof PierError && error.code === 'runtime_busy')) {
      const terminated = await forceTerminateHungBroker(stateDir);
      if (terminated.stopped) return terminated;
    }
    throw error;
  } finally {
    peer.disconnect();
  }
}

export async function openOrLaunchBrokerSocket(
  entryScript: string,
  options: BrokerLaunchOptions,
): Promise<Socket> {
  const connectOpts =
    options.connectTimeoutMs !== undefined
      ? { connectTimeoutMs: options.connectTimeoutMs }
      : undefined;
  const existing = await openBrokerSocket(options.stateDir, connectOpts);
  if (existing) return existing;
  try {
    await launchBroker(entryScript, options);
  } catch (error) {
    // Another process may have won the control-lock race and finished listening.
    const message = error instanceof Error ? error.message : String(error);
    if (message === BROKER_ALREADY_STARTED_MESSAGE) {
      for (const waitMs of [40, 80, 150, 300]) {
        const raced = await openBrokerSocket(options.stateDir, connectOpts);
        if (raced) return raced;
        await delay(waitMs);
      }
    }
    throw error;
  }
  for (const waitMs of [0, 40, 80, 150]) {
    if (waitMs > 0) await delay(waitMs);
    const next = await openBrokerSocket(options.stateDir, connectOpts);
    if (next) return next;
  }
  throw new Error('运行时托管进程未监听。');
}
