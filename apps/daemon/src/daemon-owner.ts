import { createHash } from 'node:crypto';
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
  shutdownHash: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .optional(),
});
export type DaemonOwner = z.infer<typeof schema>;

function shutdownHash(key?: string) {
  return key && createHash('sha256').update(key).digest('hex');
}

// Node's Windows spawn quotes executable and entry independently. Only
// exact `node <entry> serve` invocations qualify, even with Unicode paths.
export function windowsServeEntry(command: string) {
  const match = /^(?:"[^"]+"|\S+) (?:"([^"]+)"|([^"\s]+)) (?:"serve"|serve)$/.exec(command);
  return match?.[1] ?? match?.[2];
}

function windowsProcessStartTicks(pid: number): string | undefined {
  // Query kernel process creation ticks directly via .NET without slow WMI/DCOM calls.
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.toLowerCase() !== 'psmodulepath'),
  );
  const text = execFileSync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-InputFormat',
      'None',
      '-Command',
      `try { [Console]::Out.Write([System.Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToUniversalTime().Ticks) } catch [System.ArgumentException] {}`,
    ],
    {
      encoding: 'utf8',
      timeout: 15_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    },
  ).trim();
  return /^\d+$/.test(text) ? text : undefined;
}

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
    return { started: windowsProcessStartTicks(pid), entry: undefined };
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

let currentIdentity: ReturnType<typeof identity> | undefined;

function inspectIdentity(pid: number) {
  // The running process keeps its start time and launch arguments for its lifetime.
  return pid === process.pid ? (currentIdentity ??= identity(pid)) : identity(pid);
}

export function recordDaemonOwner(
  stateDir: string,
  pid: number,
  entry: string,
  version?: string,
  shutdownKey?: string,
) {
  const { started } = identity(pid);
  writePrivateJson(
    join(stateDir, 'daemon-owner.json'),
    schema.parse({
      pid,
      entry: resolve(entry),
      started,
      version,
      shutdownHash: shutdownHash(shutdownKey),
    }),
  );
}

// Older releases wrote only daemon.pid. Recognize their exact CLI invocation
// and retain the kernel start time across both signals, even after npm replaces it.
export function managedOwner(
  stateDir: string,
  pid: number,
  shutdownKey?: string,
  { adoptLegacy = true }: { adoptLegacy?: boolean } = {},
): DaemonOwner | undefined {
  let owner: DaemonOwner | undefined;
  try {
    owner = schema.parse(JSON.parse(readFileSync(join(stateDir, 'daemon-owner.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (owner ? owner.pid !== pid : !adoptLegacy) return;
  if (process.platform === 'win32') {
    if (!owner) return;
    if (owner.shutdownHash && owner.shutdownHash !== shutdownHash(shutdownKey)) return;
    const { started } = inspectIdentity(pid);
    if (owner.started === started) return owner;
    return;
  }
  let current;
  try {
    current = inspectIdentity(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && process.platform === 'linux') return;
    throw error;
  }
  if (!current.entry || !current.started) return;
  if (!owner) {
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
  if (owner.shutdownHash && owner.shutdownHash !== shutdownHash(shutdownKey)) return;
  if (owner.started === current.started && owner.entry === current.entry) return owner;
}
