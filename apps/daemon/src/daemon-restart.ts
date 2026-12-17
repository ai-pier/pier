import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, fstatSync, openSync, writeFileSync } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import {
  daemonPaths,
  prepareDaemonDirectory,
  replaceBackgroundDaemon,
  type DaemonOptions,
} from './daemon-control.ts';

// Re-enter the same CLI entry point in source checkouts and single-file distributions.
export const restartCommand = '__daemon-restart';

const resultSchema = z.union([
  z.object({ pid: z.number().int().positive() }),
  z.object({ error: z.string() }),
]);

// Windows has no setsid or inheritable POSIX fd 3/4 handoff. The detached
// executor owns the transition immediately. IPC only reports the outcome.
export async function restartWithIpc(entryScript: string, options: DaemonOptions, log: number) {
  const executor = spawn(process.execPath, [entryScript, restartCommand, '--execute'], {
    windowsHide: true,
    detached: true,
    stdio: ['ignore', log, log, 'ipc'],
    env: { ...process.env, PIER_STATE_DIR: options.stateDir, PIER_PORT: String(options.port) },
  });
  let reply: unknown;
  executor.once('message', (message) => {
    reply = message;
  });
  const [code] = await once(executor, 'close');
  const { logFile } = daemonPaths(options.stateDir);
  return restartResult(reply, code, options.port, logFile);
}

function restartResult(reply: unknown, code: number | null, port: number, logFile: string) {
  if (!reply) throw new Error(`Pier 重启执行器异常退出，请查看日志：${logFile}`);
  const value = resultSchema.parse(reply);
  if ('error' in value) throw new Error(value.error);
  if (code !== 0) throw new Error(`Pier 重启执行器异常退出，请查看日志：${logFile}`);
  return { started: true, pid: value.pid, port, logFile };
}

export async function restartBackgroundDaemon(entryScript: string, options: DaemonOptions) {
  prepareDaemonDirectory(options.stateDir);
  const { logFile } = daemonPaths(options.stateDir);
  const log = openSync(logFile, 'a', 0o600);
  try {
    if (process.platform === 'win32') return await restartWithIpc(entryScript, options, log);
    // fd 3 returns the result, fd 4 carries the start signal. Neither process
    // inherits the Agent's terminal, stdout or stderr.
    const bridge = spawn(process.execPath, [entryScript, restartCommand], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log, 'pipe', 'pipe'],
      env: { ...process.env, PIER_STATE_DIR: options.stateDir, PIER_PORT: String(options.port) },
    });
    const result = bridge.stdio[3];
    const start = bridge.stdio[4];
    if (!(result instanceof Readable) || !(start instanceof Writable))
      throw new Error('无法建立 Pier 重启通道。');

    // setsid isolates group signals, but a runtime may also walk descendants
    // by PPID. Reaping the intermediate parent proves the executor has detached
    // from that tree before we authorize it to stop the old daemon.
    const handoff = once(bridge, 'exit').then(([code]) => {
      if (code !== 0) throw new Error(`Pier 重启交接失败，请查看日志：${logFile}`);
      return pipeline(Readable.from(['restart']), start);
    });
    const [, reply] = await Promise.all([handoff, text(result)]);
    return restartResult(reply && JSON.parse(reply), 0, options.port, logFile);
  } finally {
    closeSync(log);
  }
}

export async function runRestartHandoff(
  entryScript: string,
  options: DaemonOptions,
  execute: boolean,
) {
  if (execute && process.send) {
    const result = await executeRestart(entryScript, options);
    // The original CLI may have exited during runtime teardown.
    if (process.connected)
      process.send(result, undefined, undefined, (error) => {
        if (error && !callerDisconnected(error)) {
          console.error(error.message);
          process.exitCode = 1;
        }
      });
    return;
  }
  if (process.platform === 'win32') throw new Error('缺少 Pier 重启 IPC 通道。');
  const channel = fstatSync(3);
  if (!channel.isSocket() && !channel.isFIFO()) throw new Error('缺少 Pier 重启结果通道。');
  if (!execute) {
    const executor = spawn(process.execPath, [entryScript, restartCommand, '--execute'], {
      detached: true,
      windowsHide: true,
      stdio: [4, 1, 2, 3],
    });
    await once(executor, 'spawn');
    executor.unref();
    return;
  }

  if (process.stdin.isTTY || (await text(process.stdin)) !== 'restart')
    throw new Error('未收到 Pier 重启交接确认。');

  const result = await executeRestart(entryScript, options);
  try {
    writeFileSync(3, JSON.stringify(result));
  } catch (error) {
    // The old runtime may already have terminated the waiting CLI.
    if (!callerDisconnected(error)) throw error;
  }
}

function callerDisconnected(error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'EPIPE' || code === 'ECONNRESET' || code === 'ERR_IPC_CHANNEL_CLOSED';
}

async function executeRestart(
  entryScript: string,
  options: DaemonOptions,
): Promise<z.infer<typeof resultSchema>> {
  try {
    const daemon = await replaceBackgroundDaemon(entryScript, options);
    return { pid: daemon.pid };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    process.exitCode = 1;
    return { error: message };
  }
}
