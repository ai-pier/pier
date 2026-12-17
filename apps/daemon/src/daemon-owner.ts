import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { versionSchema, writePrivateJson } from './upgrade-state.ts';

const schema = z.strictObject({
  pid: z.number().int().positive(),
  entry: z.string().min(1),
  started: z.string().min(1),
  version: versionSchema.optional(),
});
export type DaemonOwner = z.infer<typeof schema>;

function identity(pid: number) {
  if (process.platform === 'linux') {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const [, entry, command, ...rest] = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split(
      '\0',
    );
    return { started, entry: command === 'serve' && rest.length === 1 ? entry : undefined };
  }
  if (process.platform === 'win32') {
    const text = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Get-CimInstance Win32_Process -Filter "ProcessId=' +
          pid +
          '" | Select-Object CreationDate,CommandLine | ConvertTo-Json -Compress',
      ],
      { encoding: 'utf8', timeout: 3000 },
    );
    const info = z
      .object({ CreationDate: z.string(), CommandLine: z.string() })
      .parse(JSON.parse(text));
    return {
      started: info.CreationDate,
      entry: info.CommandLine.match(/^(?:"[^"]+"|\S+) "?(.+?)"? serve$/)?.[1],
    };
  }
  const ps = (field: string) =>
    execFileSync('ps', ['-ww', '-p', String(pid), '-o', field + '='], {
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
  const command = ps('command');
  const executable = [process.execPath, ps('comm')].find((name) => command.startsWith(name + ' '));
  return {
    started: ps('lstart'),
    entry:
      executable && command.endsWith(' serve')
        ? command.slice(executable.length + 1, -6)
        : undefined,
  };
}

export function recordDaemonOwner(stateDir: string, pid: number, entry: string, version?: string) {
  const { started } = identity(pid);
  writePrivateJson(
    join(stateDir, 'daemon-owner.json'),
    schema.parse({ pid, entry: resolve(entry), started, version }),
  );
}

// Older releases wrote only daemon.pid. Recognize their exact CLI invocation
// and retain the kernel start time across both signals, even after npm replaces it.
export function managedOwner(stateDir: string, pid: number): DaemonOwner | undefined {
  let current;
  try {
    current = identity(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && process.platform === 'linux') return;
    throw error;
  }
  if (!current.entry || !current.started) return;
  let owner: DaemonOwner;
  try {
    owner = schema.parse(JSON.parse(readFileSync(join(stateDir, 'daemon-owner.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    const entry = realpathSync(current.entry);
    if (!/[/\\]apps[/\\]daemon[/\\]src[/\\]cli\.(js|ts)$/.test(entry)) return;
    if (
      process.platform === 'linux' &&
      !readFileSync('/proc/' + pid + '/environ', 'utf8')
        .split('\0')
        .includes('PIER_STATE_DIR=' + stateDir)
    )
      return;
    owner = { pid, entry: current.entry, started: current.started };
    writePrivateJson(join(stateDir, 'daemon-owner.json'), owner);
    console.warn('pier.daemon.legacy_owner', pid);
    return owner;
  }
  if (owner.pid === pid && owner.started === current.started && owner.entry === current.entry)
    return owner;
}
