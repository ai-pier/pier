import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { closeSync, fstatSync, openSync, createWriteStream } from 'node:fs';
import { Readable, Writable } from 'node:stream';
import { text } from 'node:stream/consumers';
import { pipeline } from 'node:stream/promises';
import { z } from 'zod';
import { daemonPaths, prepareDaemonDirectory, type DaemonOptions } from './daemon-control.ts';
import { buildDaemonLaunchEnv } from './daemon-env.ts';

const resultSchema = z.union([z.object({ result: z.unknown() }), z.object({ error: z.string() })]);
function unpack(reply: unknown, code: number | null, logFile: string) {
  if (!reply) throw new Error(`Pier 重启执行器异常退出，请查看日志：${logFile}`);
  const value = resultSchema.parse(reply);
  if ('error' in value) throw new Error(value.error);
  if (code !== 0) throw new Error(`Pier 重启执行器异常退出，请查看日志：${logFile}`);
  return value.result;
}

// Windows does not inherit POSIX file descriptors 3/4. Keep plans off the
// command line, and let the executor finish even if its IPC peer goes away.
export async function detachWithIpc(
  entryScript: string,
  command: string,
  options: DaemonOptions,
  log: number,
  payload: unknown,
  env = process.env,
) {
  const child = spawn(process.execPath, [entryScript, command, '--execute', '--read-plan'], {
    windowsHide: true,
    detached: true,
    stdio: ['pipe', log, log, 'ipc'],
    env: {
      ...buildDaemonLaunchEnv(env, options.stateDir),
      PIER_STATE_DIR: options.stateDir,
      PIER_PORT: String(options.port),
    },
  });
  let reply: unknown;
  child.once('message', (message) => {
    reply = message;
  });
  const [[code]] = await Promise.all([
    once(child, 'close'),
    pipeline(Readable.from([JSON.stringify(payload)]), child.stdin!),
  ]);
  return unpack(reply, code, daemonPaths(options.stateDir).logFile);
}

export async function detach(
  entryScript: string,
  command: string,
  options: DaemonOptions,
  payload: unknown,
  env = process.env,
): Promise<unknown> {
  prepareDaemonDirectory(options.stateDir);
  const { logFile } = daemonPaths(options.stateDir);
  const log = openSync(logFile, 'a', 0o600);
  try {
    if (process.platform === 'win32')
      return await detachWithIpc(entryScript, command, options, log, payload, env);
    // fd 3 returns the result, fd 4 carries the start signal. Neither process
    // inherits the Agent's terminal, stdout or stderr.
    const bridge = spawn(process.execPath, [entryScript, command], {
      detached: true,
      windowsHide: true,
      stdio: ['ignore', log, log, 'pipe', 'pipe'],
      env: {
        ...buildDaemonLaunchEnv(env, options.stateDir),
        PIER_STATE_DIR: options.stateDir,
        PIER_PORT: String(options.port),
      },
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
      return pipeline(Readable.from([JSON.stringify(payload)]), start);
    });
    const [, reply] = await Promise.all([handoff, text(result)]);
    return unpack(reply && JSON.parse(reply), 0, logFile);
  } finally {
    closeSync(log);
  }
}

export async function receiveHandoff(
  entryScript: string,
  command: string,
  execute: boolean,
  operation: (payload: unknown) => Promise<unknown>,
) {
  const ipc = execute && !!process.send;
  if (!ipc) {
    if (process.platform === 'win32') throw new Error('缺少 Pier 重启 IPC 通道。');
    const channel = fstatSync(3);
    if (!channel.isSocket() && !channel.isFIFO()) throw new Error('缺少 Pier 重启结果通道。');
    if (!execute) {
      const executor = spawn(process.execPath, [entryScript, command, '--execute'], {
        detached: true,
        windowsHide: true,
        stdio: [4, 1, 2, 3],
      });
      await once(executor, 'spawn');
      executor.unref();
      return;
    }
  }
  // Phase-one IPC callers supplied no plan and always requested a restart.
  const readPlan = !ipc || process.argv.includes('--read-plan');
  if (readPlan && process.stdin.isTTY) throw new Error('未收到 Pier 重启交接确认。');

  let result: z.infer<typeof resultSchema>;
  try {
    result = { result: await operation(readPlan ? JSON.parse(await text(process.stdin)) : null) };
  } catch (error) {
    result = { error: error instanceof Error ? error.message : String(error) };
    console.error(result.error);
    process.exitCode = 1;
  }

  try {
    if (ipc) {
      if (process.connected)
        await new Promise<void>((resolve, reject) => {
          process.send!(result, undefined, undefined, (error) =>
            error ? reject(error) : resolve(),
          );
        });
      return;
    }
    const output = createWriteStream('', { fd: 3, autoClose: true });
    await pipeline(Readable.from([JSON.stringify(result)]), output);
  } catch (error) {
    // The old runtime may already have terminated the waiting CLI.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'EPIPE' && code !== 'ECONNRESET' && code !== 'ERR_IPC_CHANNEL_CLOSED') throw error;
  }
}
