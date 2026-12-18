import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline/promises';
import { openLocalPier } from '@ai-pier/sdk/local';
import { requestWindowsShutdown, windowsDaemon } from './windows-shutdown.ts';

export async function launchWorkspace(entry: string, open?: () => Promise<void>) {
  const shutdown = new AbortController();
  const server = spawn(process.execPath, [entry, 'serve'], {
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
    windowsHide: true,
    detached: process.platform !== 'win32',
  });
  let shutdownKey: string | undefined;
  const stopped = new Promise<number | null>((resolve) => server.once('close', resolve));
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const stop = () => shutdown.abort();
  for (const signal of signals) process.once(signal, stop);
  try {
    const [ready] = await Promise.race([
      once(server, 'message', {
        signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(30_000)]),
      }),
      stopped.then((code) => {
        throw new Error(`Pier 服务未能启动，退出码 ${code ?? '未知'}。`);
      }),
    ]);
    if (ready?.type !== 'pier.ready') throw new Error('未收到 Pier 服务就绪确认。');
    if (process.platform === 'win32')
      shutdownKey = windowsDaemon.parse({ ...ready, pid: server.pid }).shutdownKey;
    if (ready.canJoin) {
      const prompt = createInterface({ input: process.stdin, output: process.stderr });
      const closePrompt = () => prompt.close();
      shutdown.signal.addEventListener('abort', closePrompt, { once: true });
      void stopped.then(closePrompt);
      try {
        const invitation = process.stdin.isTTY
          ? await prompt.question('粘贴设备配对链接后回车。只启动本机请直接回车。\n', {
              signal: shutdown.signal,
            })
          : (await prompt[Symbol.asyncIterator]().next()).value;
        if (invitation?.trim() && !shutdown.signal.aborted)
          await openLocalPier().registerDevice(invitation.trim(), { signal: shutdown.signal });
      } finally {
        shutdown.signal.removeEventListener('abort', closePrompt);
        closePrompt();
      }
    }
    if (shutdown.signal.aborted) return;
    if (!server.connected) throw new Error('Pier 服务已退出。');
    if (open) {
      try {
        await open();
      } catch {
        console.error('浏览器未能打开。可在另一个终端运行 pier open。');
      }
    }
    console.log('Pier 正在运行，按 Ctrl+C 停止。');
    if (!shutdown.signal.aborted) await Promise.race([stopped, once(shutdown.signal, 'abort')]);
    if (!shutdown.signal.aborted) process.exitCode = server.exitCode ?? 1;
  } catch (error) {
    if (!shutdown.signal.aborted) throw error;
  } finally {
    if (server.exitCode === null && server.signalCode === null) {
      if (shutdownKey) await requestWindowsShutdown(shutdownKey);
      else server.kill('SIGTERM');
    }
    await stopped;
    for (const signal of signals) process.removeListener(signal, stop);
  }
}
