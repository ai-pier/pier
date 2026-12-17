import { execFile, type ExecFileOptions } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Invoke npm.cmd's JS entry with the same Node as Pier. Registry URLs, package
// paths and other user input must never be interpreted by cmd.exe.
export function runNpm(args: string[], options: ExecFileOptions) {
  const opts = { ...options, windowsHide: true, encoding: 'utf8' as const };
  if (process.platform !== 'win32') return run('npm', args, opts);
  const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return run(process.execPath, [npm, ...args], opts);
}
