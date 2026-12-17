import { runNpm } from './npm-command.ts';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import { cliPackage } from './upgrade-snapshot.ts';

function npm(args: string[]) {
  return runNpm(args, { timeout: 180000, killSignal: 'SIGKILL' });
}

export async function globalInstall(script: string, target: string) {
  const entry = realpathSync(script);
  const pkg = cliPackage(entry);
  if (!pkg)
    throw new Error('源码或非全局安装请使用 --entry 和 --target-version 指定已准备的 CLI。');
  const root = (await npm(['root', '-g'])).stdout.trim();
  if (realpathSync(join(root, '@ai-pier', 'cli')) !== pkg.root)
    throw new Error('当前 CLI 与 npm 全局安装目录不一致。');
  return async () => {
    await npm(['install', '-g', '--no-audit', '--no-fund', '@ai-pier/cli@' + target]);
    const installed = cliPackage(entry);
    if (!installed || (target !== 'latest' && installed.version !== target))
      throw new Error('目标版本校验失败。');
    return { entry, version: installed.version };
  };
}
