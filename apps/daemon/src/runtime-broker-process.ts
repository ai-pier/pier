import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { lstatSync, readFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import {
  BrokerPeer,
  runtimeBrokerCommand,
  runtimeBrokerPaths,
  type BrokerStatus,
} from './runtime-broker-protocol.ts';

export interface BrokerLaunchOptions {
  stateDir: string;
  env?: NodeJS.ProcessEnv;
}

/**
 * Spawn the detached runtime broker through the handoff-pipe bootstrap. The
 * intermediate parent exits 0 only after the resident executor has taken over;
 * the returned pipes are released once the ready frame is acknowledged.
 */
export async function launchBroker(entryScript: string, options: BrokerLaunchOptions) {
  const { stateDir, env = process.env } = options;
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
  const [code] = await once(bridge, 'exit');
  if (code !== 0) throw new Error('运行时托管交接失败。');
  // Only start after the intermediate parent is reaped, outside the daemon's process tree.
  start.end('start');
  const message = await reply;
  // The resident executor keeps stdin open. Release both ends of the full-duplex
  // handoff pipes once it has acknowledged startup.
  start.destroy();
  result.destroy();
  if (!message) throw new Error('未收到运行时托管就绪确认。');
  const ready = JSON.parse(message);
  if (ready.error) throw new Error(ready.error);
}

export async function openBrokerSocket(stateDir: string): Promise<Socket | undefined> {
  const { metaFile } = runtimeBrokerPaths(stateDir);
  try {
    const { socketPath } = JSON.parse(readFileSync(metaFile, 'utf8'));
    const stat = lstatSync(socketPath);
    if (!stat.isSocket() || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600)
      throw new Error('运行时托管套接字权限异常。');
    const socket = createConnection(socketPath);
    await once(socket, 'connect');
    return socket;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error;
    return undefined;
  }
}

export async function inspectRuntimeBroker(
  stateDir: string,
): Promise<BrokerStatus | { running: false }> {
  const socket = await openBrokerSocket(stateDir);
  if (!socket) return { running: false };
  const peer = new BrokerPeer(socket, async () => {});
  try {
    return await peer.request<BrokerStatus>({ method: 'broker.status' });
  } finally {
    peer.disconnect();
  }
}

export async function stopRuntimeBroker(stateDir: string, { force = false } = {}) {
  const socket = await openBrokerSocket(stateDir);
  if (!socket) return { stopped: false };
  const peer = new BrokerPeer(socket, async () => {});
  try {
    return await peer.request<{ stopped: boolean; pid?: number }>({
      method: 'broker.shutdown',
      force,
    });
  } finally {
    peer.disconnect();
  }
}

export async function openOrLaunchBrokerSocket(
  entryScript: string,
  options: BrokerLaunchOptions,
): Promise<Socket> {
  const existing = await openBrokerSocket(options.stateDir);
  if (existing) return existing;
  await launchBroker(entryScript, options);
  const next = await openBrokerSocket(options.stateDir);
  if (!next) throw new Error('运行时托管进程未监听。');
  return next;
}
