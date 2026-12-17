import { execFile } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { cliPackage } from './upgrade-snapshot.ts';

const exec = promisify(execFile);
async function npm(args: string[]) {
  const options = { timeout: 180000, killSignal: 'SIGKILL' as const };
  // Avoid a shell on every platform, including Windows npm.cmd installations.
  return process.platform === 'win32'
    ? exec(
        process.execPath,
        [join(dirname(process.execPath), 'node_modules/npm/bin/npm-cli.js'), ...args],
        options,
      )
    : exec('npm', args, options);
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
