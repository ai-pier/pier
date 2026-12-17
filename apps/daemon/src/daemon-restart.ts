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

export async function restartBackgroundDaemon(entryScript: string, options: DaemonOptions) {
  prepareDaemonDirectory(options.stateDir);
  const { logFile } = daemonPaths(options.stateDir);
  const log = openSync(logFile, 'a', 0o600);
  try {
    // fd 3 returns the result, fd 4 carries the start signal. Neither process
    // inherits the Agent's terminal, stdout or stderr.
    const bridge = spawn(process.execPath, [entryScript, restartCommand], {
      detached: true,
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
    if (!reply) throw new Error(`Pier 重启执行器异常退出，请查看日志：${logFile}`);
    const value = resultSchema.parse(JSON.parse(reply));
    if ('error' in value) throw new Error(value.error);
    return { started: true, pid: value.pid, port: options.port, logFile };
  } finally {
    closeSync(log);
  }
}

export async function runRestartHandoff(
  entryScript: string,
  options: DaemonOptions,
  execute: boolean,
) {
  const channel = fstatSync(3);
  if (!channel.isSocket() && !channel.isFIFO()) throw new Error('缺少 Pier 重启结果通道。');
  if (!execute) {
    const executor = spawn(process.execPath, [entryScript, restartCommand, '--execute'], {
      detached: true,
      stdio: [4, 1, 2, 3],
    });
    await once(executor, 'spawn');
    executor.unref();
    return;
  }

  if (process.stdin.isTTY || (await text(process.stdin)) !== 'restart')
    throw new Error('未收到 Pier 重启交接确认。');

  let result: z.infer<typeof resultSchema>;
  try {
    const daemon = await replaceBackgroundDaemon(entryScript, options);
    result = { pid: daemon.pid };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
    console.error(result.error);
    process.exitCode = 1;
  }

  try {
    writeFileSync(3, JSON.stringify(result));
  } catch (error) {
    // The old runtime may already have terminated the waiting CLI.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPIPE' && code !== 'ECONNRESET') throw error;
  }
}
