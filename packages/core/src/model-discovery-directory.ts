import { realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute } from 'node:path';
import { PierError } from './error.ts';

export async function defaultModelDiscoveryDirectory(
  roots: readonly string[],
  visible: (directory: string) => boolean,
) {
  const candidates = [...new Set([...roots, homedir(), process.cwd()])];
  for (const candidate of candidates) {
    if (!candidate || !isAbsolute(candidate)) continue;
    try {
      const directory = await realpath(candidate);
      if ((await stat(directory)).isDirectory() && visible(directory)) return directory;
    } catch {
      // This candidate is unavailable. Evaluate the remaining configured discovery roots.
    }
  }
  throw new PierError('invalid_directory', '请提供可访问的工作目录以查询可用模型。', 400);
}
