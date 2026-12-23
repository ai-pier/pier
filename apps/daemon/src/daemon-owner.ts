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

export const UNIX_PS_TIMEOUT_MS = 10_000;

export interface ProcessIdentity {
  started: string | undefined;
  entry: string | undefined;
}

export interface UnixPsOptions {
  encoding: 'utf8';
  timeout: number;
  stdio: ['ignore', 'pipe', 'pipe'];
  env: NodeJS.ProcessEnv;
}

export type UnixPsRunner = (args: string[], options: UnixPsOptions) => string;

export interface ManagedOwnerOptions {
  adoptLegacy?: boolean;
  platform?: NodeJS.Platform;
  runUnixPs?: UnixPsRunner;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
}

const UNIX_PS_C_LSTART_PATTERN =
  '(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\\s+\\d{1,2}\\s+\\d{2}:\\d{2}:\\d{2}\\s+\\d{4}';
const UNIX_PS_C_LSTART_RE = new RegExp(`^${UNIX_PS_C_LSTART_PATTERN}$`);
const UNIX_PS_LSTART_AND_COMMAND_RE = new RegExp(`^(${UNIX_PS_C_LSTART_PATTERN})\\s+([\\s\\S]+)$`);

const defaultUnixPsRunner: UnixPsRunner = (args, options) => execFileSync('ps', args, options);

export function parseUnixPsLstartAndCommand(
  output: string,
): { started: string; command: string } | undefined {
  const trimmed = output.trim();
  if (!trimmed) return undefined;
  const match = UNIX_PS_LSTART_AND_COMMAND_RE.exec(trimmed);
  if (!match) return undefined;
  return { started: match[1], command: match[2] };
}

function outputText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (Buffer.isBuffer(value)) return value.toString('utf8').trim();
  return '';
}

export function isMissingUnixPsProcessError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as {
    code?: unknown;
    status?: unknown;
    signal?: unknown;
    stdout?: unknown;
    stderr?: unknown;
  };
  if (err.code !== undefined && err.code !== null) return false;
  if (err.signal !== undefined && err.signal !== null) return false;
  if (typeof err.status !== 'number' || err.status === 0) return false;
  return outputText(err.stdout) === '' && outputText(err.stderr) === '';
}

export function inspectUnixPsIdentity(
  pid: number,
  {
    runPs = defaultUnixPsRunner,
    execPath = process.execPath,
    env = process.env,
  }: {
    runPs?: UnixPsRunner;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): ProcessIdentity {
  const psOptions: UnixPsOptions = {
    encoding: 'utf8',
    timeout: UNIX_PS_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, LC_ALL: 'C' },
  };
  const combined = runPs(['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], psOptions);
  const parsed = parseUnixPsLstartAndCommand(combined);
  if (!parsed) return { started: undefined, entry: undefined };
  const { started, command } = parsed;
  if (!command.endsWith(' serve')) return { started, entry: undefined };
  let executable: string | undefined;
  if (command.startsWith(execPath + ' ')) {
    executable = execPath;
  } else {
    const comm = runPs(['-ww', '-p', String(pid), '-o', 'comm='], psOptions).trim();
    if (comm && command.startsWith(comm + ' ')) executable = comm;
  }
  const entry = executable ? command.slice(executable.length + 1, -6) : undefined;
  return { started, entry: entry || undefined };
}

function inspectUnixPsInheritedLstart(
  pid: number,
  {
    runPs = defaultUnixPsRunner,
    env = process.env,
  }: {
    runPs?: UnixPsRunner;
    env?: NodeJS.ProcessEnv;
  } = {},
): string | undefined {
  const output = runPs(['-ww', '-p', String(pid), '-o', 'lstart='], {
    encoding: 'utf8',
    timeout: UNIX_PS_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env },
  }).trim();
  return output || undefined;
}

function identity(
  pid: number,
  {
    platform = process.platform,
    runUnixPs,
    execPath,
    env,
  }: {
    platform?: NodeJS.Platform;
    runUnixPs?: UnixPsRunner;
    execPath?: string;
    env?: NodeJS.ProcessEnv;
  } = {},
): ProcessIdentity {
  if (platform === 'linux') {
    const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
    const started = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    const [, entry, command, ...rest] = readFileSync('/proc/' + pid + '/cmdline', 'utf8').split(
      '\0',
    );
    return { started, entry: command === 'serve' && rest.length === 1 ? entry : undefined };
  }
  if (platform === 'win32') {
    return { started: windowsProcessStartTicks(pid), entry: undefined };
  }
  return inspectUnixPsIdentity(pid, { runPs: runUnixPs, execPath, env });
}

let currentIdentity: ProcessIdentity | undefined;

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
  {
    adoptLegacy = true,
    platform = process.platform,
    runUnixPs,
    execPath,
    env,
  }: ManagedOwnerOptions = {},
): DaemonOwner | undefined {
  let owner: DaemonOwner | undefined;
  try {
    owner = schema.parse(JSON.parse(readFileSync(join(stateDir, 'daemon-owner.json'), 'utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  if (owner ? owner.pid !== pid : !adoptLegacy) return;
  if (platform === 'win32') {
    if (!owner) return;
    if (owner.shutdownHash && owner.shutdownHash !== shutdownHash(shutdownKey)) return;
    const { started } = inspectIdentity(pid);
    if (owner.started === started) return owner;
    return;
  }
  const hasOverrides =
    platform !== process.platform ||
    runUnixPs !== undefined ||
    execPath !== undefined ||
    env !== undefined;
  let current: ProcessIdentity;
  try {
    current = hasOverrides
      ? identity(pid, { platform, runUnixPs, execPath, env })
      : inspectIdentity(pid);
  } catch (error) {
    if (platform === 'linux' && (error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (platform !== 'linux' && isMissingUnixPsProcessError(error)) return;
    throw error;
  }
  if (!current.entry || !current.started) return;
  if (!owner) {
    let entry: string;
    try {
      entry = realpathSync(current.entry);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw error;
    }
    if (!/[/\\]apps[/\\]daemon[/\\]src[/\\]cli\.(js|ts)$/.test(entry)) return;
    if (
      platform === 'linux' &&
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
  if (owner.entry !== current.entry) return;
  if (owner.started === current.started) return owner;
  // Legacy compatibility boundary for pre-LC_ALL=C daemon-owner.json records
  // written under non-C locales (e.g. zh_CN.UTF-8) on macOS/BSD. Once restarted
  // under this release, daemon-owner.json is rewritten with canonical LC_ALL=C
  // timestamps; remove after legacy upgrades have cycled.
  if (platform !== 'linux' && !UNIX_PS_C_LSTART_RE.test(owner.started)) {
    let inheritedStarted: string | undefined;
    try {
      inheritedStarted = inspectUnixPsInheritedLstart(pid, { runPs: runUnixPs, env });
    } catch (error) {
      if (isMissingUnixPsProcessError(error)) return;
      throw error;
    }
    if (inheritedStarted && owner.started === inheritedStarted) {
      console.warn('pier.daemon.legacy_locale_owner', pid);
      return owner;
    }
  }
}
