import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

export type IsolationStrategy = 'bwrap' | 'temp-home-jail';

export interface SandboxExecutionContext {
  readonly strategy: IsolationStrategy;
  readonly rootDir: string;
  readonly homeDir: string;
  readonly workDir: string;
  resolveSafePath(relPath: string): string;
  runCommand(
    command: string,
    args: readonly string[],
    options?: { timeoutMs?: number; env?: Record<string, string> },
  ): { status: number | null; stdout: string; stderr: string; timedOut: boolean };
  cleanup(): void;
}

export function detectBwrapAvailability(platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'linux') return false;
  const probe = spawnSync('bwrap', ['--version'], {
    encoding: 'utf8',
    timeout: 3_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return probe.status === 0;
}

export function assertPathInsideRoot(rootDir: string, candidatePath: string): string {
  const normalizedRoot = resolve(rootDir);
  const resolvedTarget = isAbsolute(candidatePath)
    ? resolve(candidatePath)
    : resolve(normalizedRoot, candidatePath);
  const rel = relative(normalizedRoot, resolvedTarget);
  if (rel.startsWith('..') || isAbsolute(rel)) {
    throw new Error(`Sandbox path escape blocked: ${candidatePath}`);
  }
  return resolvedTarget;
}

export function createIsolatedSandbox(
  options: {
    prefix?: string;
    preferBwrap?: boolean;
    platform?: NodeJS.Platform;
    bwrapAvailable?: boolean;
  } = {},
): SandboxExecutionContext {
  const prefix = options.prefix ?? 'pier-eval-sandbox-';
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  const homeDir = join(rootDir, 'home');
  const workDir = join(rootDir, 'workspace');
  const sandboxTmpDir = join(rootDir, 'tmp');
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(workDir, { recursive: true });
  mkdirSync(sandboxTmpDir, { recursive: true });
  const canBwrap =
    (options.preferBwrap ?? true) &&
    (options.bwrapAvailable ?? detectBwrapAvailability(options.platform));
  const strategy: IsolationStrategy = canBwrap ? 'bwrap' : 'temp-home-jail';

  const makeSafeEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const basePath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    return {
      PATH: basePath,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_CACHE_HOME: join(homeDir, '.cache'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      TMPDIR: join(rootDir, 'tmp'),
      NO_COLOR: '1',
      ...extra,
    };
  };

  return {
    strategy,
    rootDir,
    homeDir,
    workDir,
    resolveSafePath(relPath: string): string {
      return assertPathInsideRoot(workDir, relPath);
    },
    runCommand(command, args, cmdOptions = {}) {
      const timeout = cmdOptions.timeoutMs ?? 60_000;
      const env = makeSafeEnv(cmdOptions.env);
      if (strategy === 'bwrap') {
        const bwrapArgs = [
          '--ro-bind',
          '/usr',
          '/usr',
          '--ro-bind-try',
          '/bin',
          '/bin',
          '--ro-bind-try',
          '/lib',
          '/lib',
          '--ro-bind-try',
          '/lib64',
          '/lib64',
          '--ro-bind-try',
          '/etc/alternatives',
          '/etc/alternatives',
          '--bind',
          rootDir,
          rootDir,
          '--unshare-net',
          '--die-with-parent',
          '--chdir',
          workDir,
          command,
          ...args,
        ];
        const result = spawnSync('bwrap', bwrapArgs, {
          cwd: workDir,
          env,
          encoding: 'utf8',
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        });
        const bwrapFailedToInit = result.status !== 0 && (result.stderr ?? '').includes('bwrap:');
        if (!bwrapFailedToInit) {
          return {
            status: result.status,
            stdout: result.stdout ?? '',
            stderr: result.stderr ?? '',
            timedOut:
              result.error?.name === 'Error' &&
              (result.error as NodeJS.ErrnoException).code === 'ETIMEDOUT',
          };
        }
      }

      const fallback = spawnSync(command, args, {
        cwd: workDir,
        env,
        encoding: 'utf8',
        timeout,
        maxBuffer: 4 * 1024 * 1024,
      });
      return {
        status: fallback.status,
        stdout: fallback.stdout ?? '',
        stderr: fallback.stderr ?? '',
        timedOut:
          fallback.error?.name === 'Error' &&
          (fallback.error as NodeJS.ErrnoException).code === 'ETIMEDOUT',
      };
    },
    cleanup(): void {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
