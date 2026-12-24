import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  isMissingUnixPsProcessError,
  parseUnixPsLstartAndCommand,
  UNIX_PS_TIMEOUT_MS,
  type UnixPsRunner,
} from './daemon-owner.ts';
import { runtimeBrokerCommand, runtimeBrokerPaths } from './runtime-broker-protocol.ts';

export interface BrokerProcessIdentity {
  started: string | undefined;
  isBrokerCommand: boolean;
  stateDir?: string;
}

export interface BrokerOwnerMeta {
  pid: number;
  processStarted?: string;
  stateDir?: string;
  socketPath?: string;
}

export interface VerifyBrokerProcessOptions {
  platform?: NodeJS.Platform;
  currentPid?: number;
  readLinuxProc?: (path: string) => string;
  runUnixPs?: UnixPsRunner;
  readWindowsStartTicks?: (pid: number) => string | undefined;
  env?: NodeJS.ProcessEnv;
}

const defaultUnixPsRunner: UnixPsRunner = (args, options) => execFileSync('ps', args, options);

function readWindowsProcessStartTicks(pid: number): string | undefined {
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

function isBrokerCommandArgs(args: readonly string[]): boolean {
  const cmdIndex = args.indexOf(runtimeBrokerCommand);
  return cmdIndex >= 1 && args[cmdIndex + 1] === '--execute';
}

function isBrokerCommandLine(command: string): boolean {
  const tokens = command.trim().split(/\s+/);
  return isBrokerCommandArgs(tokens);
}

/**
 * Inspect live OS process identity (kernel start time, broker CLI arguments,
 * and Linux `PIER_STATE_DIR` ownership) for PID-reuse-safe signal checks.
 */
export function readBrokerProcessIdentity(
  pid: number,
  options: VerifyBrokerProcessOptions = {},
): BrokerProcessIdentity | undefined {
  const platform = options.platform ?? process.platform;
  if (platform === 'linux') {
    const readProc = options.readLinuxProc ?? ((path: string) => readFileSync(path, 'utf8'));
    try {
      const stat = readProc(`/proc/${pid}/stat`);
      const closeParen = stat.lastIndexOf(')');
      const started = closeParen >= 0 ? stat.slice(closeParen + 2).split(' ')[19] : undefined;
      const cmdline = readProc(`/proc/${pid}/cmdline`).split('\0').filter(Boolean);
      let stateDir: string | undefined;
      try {
        const envEntries = readProc(`/proc/${pid}/environ`).split('\0');
        const prefix = 'PIER_STATE_DIR=';
        const found = envEntries.find((entry) => entry.startsWith(prefix));
        if (found) stateDir = found.slice(prefix.length);
      } catch {
        /* environ may be unreadable across privilege boundaries */
      }
      return {
        started: started || undefined,
        isBrokerCommand: isBrokerCommandArgs(cmdline),
        ...(stateDir !== undefined && { stateDir }),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }
  if (platform === 'win32') {
    const started = (options.readWindowsStartTicks ?? readWindowsProcessStartTicks)(pid);
    return started ? { started, isBrokerCommand: true } : undefined;
  }
  const runPs = options.runUnixPs ?? defaultUnixPsRunner;
  try {
    const combined = runPs(['-ww', '-p', String(pid), '-o', 'lstart=', '-o', 'command='], {
      encoding: 'utf8',
      timeout: UNIX_PS_TIMEOUT_MS,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...(options.env ?? process.env), LC_ALL: 'C' },
    });
    const parsed = parseUnixPsLstartAndCommand(combined);
    if (!parsed) return { started: undefined, isBrokerCommand: false };
    return {
      started: parsed.started,
      isBrokerCommand: isBrokerCommandLine(parsed.command),
    };
  } catch (error) {
    if (isMissingUnixPsProcessError(error)) return undefined;
    throw error;
  }
}

export function readBrokerOwnerMeta(stateDir: string): BrokerOwnerMeta | undefined {
  const { metaFile } = runtimeBrokerPaths(stateDir);
  try {
    const parsed = JSON.parse(readFileSync(metaFile, 'utf8')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return undefined;
    if (typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
      return undefined;
    }
    return {
      pid: parsed.pid,
      ...(typeof parsed.processStarted === 'string' && parsed.processStarted
        ? { processStarted: parsed.processStarted }
        : {}),
      ...(typeof parsed.stateDir === 'string' && parsed.stateDir
        ? { stateDir: parsed.stateDir }
        : {}),
      ...(typeof parsed.socketPath === 'string' && parsed.socketPath
        ? { socketPath: parsed.socketPath }
        : {}),
    };
  } catch {
    return undefined;
  }
}

export type BrokerOwnerVerification =
  | { verified: true; pid: number }
  | {
      verified: false;
      reason:
        | 'missing_meta'
        | 'self_pid'
        | 'missing_start_identity'
        | 'state_dir_mismatch'
        | 'process_exited'
        | 'command_mismatch'
        | 'start_time_mismatch'
        | 'inspect_failed';
      staleMetadata: boolean;
    };

/**
 * Strictly verify that the PID recorded in `runtime-broker.json` still belongs
 * to THIS stateDir's `__runtime-broker --execute` process before sending any
 * termination signal. Prevents killing an unrelated host process after PID reuse.
 */
export function verifyBrokerOwnerForTermination(
  stateDir: string,
  meta: BrokerOwnerMeta | undefined,
  options: VerifyBrokerProcessOptions = {},
): BrokerOwnerVerification {
  if (!meta) return { verified: false, reason: 'missing_meta', staleMetadata: false };
  const currentPid = options.currentPid ?? process.pid;
  if (meta.pid === currentPid) {
    return { verified: false, reason: 'self_pid', staleMetadata: false };
  }
  if (!meta.processStarted) {
    return { verified: false, reason: 'missing_start_identity', staleMetadata: false };
  }
  const normalizedTarget = resolve(stateDir);
  if (meta.stateDir && resolve(meta.stateDir) !== normalizedTarget) {
    return { verified: false, reason: 'state_dir_mismatch', staleMetadata: false };
  }
  let live: BrokerProcessIdentity | undefined;
  try {
    live = readBrokerProcessIdentity(meta.pid, options);
  } catch {
    return { verified: false, reason: 'inspect_failed', staleMetadata: false };
  }
  if (!live) {
    return { verified: false, reason: 'process_exited', staleMetadata: true };
  }
  if (!live.isBrokerCommand) {
    return { verified: false, reason: 'command_mismatch', staleMetadata: true };
  }
  if (!live.started || live.started !== meta.processStarted) {
    return { verified: false, reason: 'start_time_mismatch', staleMetadata: true };
  }
  if (live.stateDir !== undefined && resolve(live.stateDir) !== normalizedTarget) {
    return { verified: false, reason: 'state_dir_mismatch', staleMetadata: true };
  }
  return { verified: true, pid: meta.pid };
}
