import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

export const pierDatabase = 'pier.sqlite';
export const accessTokenKey = 'access-token';

export function sourcePath(path: string) {
  if (!isAbsolute(path)) throw new Error('数据目录必须使用绝对路径');
  return existsSync(path) ? realpathSync(path) : resolve(path);
}

export function requirePrivateStateDirectory(directory: string) {
  const owner = statSync(directory);
  if (
    !owner.isDirectory() ||
    (process.getuid && (owner.uid !== process.getuid() || (owner.mode & 0o077) !== 0))
  )
    throw new Error('PIER_STATE_DIR 必须是当前用户私有目录（权限 0700）');
}

export function localPierConfig(env: NodeJS.ProcessEnv = process.env) {
  const port = Number(env.PIER_PORT ?? 4477);
  if (!Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error('PIER_PORT 应为 1 到 65535 的整数');
  const state = sourcePath(
    env.PIER_STATE_DIR ?? join(env.XDG_STATE_HOME ?? join(homedir(), '.local/state'), 'ai-pier'),
  );
  return { port, state };
}
