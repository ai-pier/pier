import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

export type IsolationStrategy = 'bwrap' | 'temp-home-jailed';

export interface SandboxCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  effectiveStrategy: IsolationStrategy;
}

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
  ): SandboxCommandResult;
  runCommandAsync(
    command: string,
    args: readonly string[],
    options?: { timeoutMs?: number; env?: Record<string, string>; signal?: AbortSignal },
  ): Promise<SandboxCommandResult>;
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
    strictIsolation?: boolean;
    platform?: NodeJS.Platform;
    bwrapAvailable?: boolean;
  } = {},
): SandboxExecutionContext {
  const prefix = options.prefix ?? 'pier-eval-sandbox-';
  const rootDir = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(rootDir, 0o700);
  const homeDir = join(rootDir, 'home');
  const workDir = join(rootDir, 'workspace');
  const sandboxTmpDir = join(rootDir, 'tmp');
  mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  mkdirSync(sandboxTmpDir, { recursive: true, mode: 0o700 });

  const wantBwrap = options.preferBwrap ?? process.platform === 'linux';
  const bwrapPresent = options.bwrapAvailable ?? detectBwrapAvailability(options.platform);
  if (options.strictIsolation && (!wantBwrap || !bwrapPresent)) {
    rmSync(rootDir, { recursive: true, force: true });
    throw new Error('Strict sandbox isolation requires bwrap, which is unavailable on this host.');
  }

  let currentStrategy: IsolationStrategy = wantBwrap && bwrapPresent ? 'bwrap' : 'temp-home-jailed';

  const makeSafeEnv = (extra: Record<string, string> = {}): NodeJS.ProcessEnv => {
    const basePath = process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin';
    return {
      PATH: basePath,
      HOME: homeDir,
      XDG_CONFIG_HOME: join(homeDir, '.config'),
      XDG_CACHE_HOME: join(homeDir, '.cache'),
      XDG_DATA_HOME: join(homeDir, '.local', 'share'),
      TMPDIR: sandboxTmpDir,
      NO_COLOR: '1',
      ...extra,
    };
  };

  const buildBwrapArgs = (command: string, args: readonly string[]): string[] => {
    const extraRoBinds: string[] = [];
    if (isAbsolute(command) && !command.startsWith('/usr/') && !command.startsWith('/bin/')) {
      const toolPrefix = dirname(dirname(command));
      if (toolPrefix && toolPrefix !== '/') {
        extraRoBinds.push('--ro-bind-try', toolPrefix, toolPrefix);
      }
    }
    return [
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
      ...extraRoBinds,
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
  };

  const spawnAsync = (
    execCmd: string,
    execArgs: readonly string[],
    env: NodeJS.ProcessEnv,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<{
    status: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
    error?: Error;
  }> =>
    new Promise((resolveResult) => {
      if (signal?.aborted) {
        resolveResult({ status: null, stdout: '', stderr: 'aborted', timedOut: false });
        return;
      }
      const useProcessGroup = process.platform !== 'win32';
      const child = spawn(execCmd, [...execArgs], {
        cwd: workDir,
        env,
        detached: useProcessGroup,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const maxBytes = 4 * 1024 * 1024;
      let stdout = '';
      let stderr = '';
      let timedOut = false;
      let terminating = false;
      let settled = false;
      let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
      let reapPollTimer: ReturnType<typeof setTimeout> | undefined;

      const isProcessGroupAlive = (): boolean => {
        const pid = child.pid;
        if (!useProcessGroup || typeof pid !== 'number' || pid <= 0) return false;
        try {
          process.kill(-pid, 0);
          return true;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          return code !== 'ESRCH';
        }
      };

      const sendSignalToTree = (sig: NodeJS.Signals) => {
        const pid = child.pid;
        if (useProcessGroup && typeof pid === 'number' && pid > 0) {
          try {
            process.kill(-pid, sig);
            return;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException | undefined)?.code;
            if (code === 'ESRCH') return;
            console.warn(`[ai-pier/eval] Failed to signal process group -${pid} (${sig}):`, error);
          }
        }
        try {
          child.kill(sig);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | undefined)?.code;
          if (code !== 'ESRCH') {
            console.warn(`[ai-pier/eval] Failed to signal child process (${sig}):`, error);
          }
        }
      };

      const finish = (res: {
        status: number | null;
        stdout: string;
        stderr: string;
        timedOut: boolean;
        error?: Error;
      }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (forceKillTimer) {
          clearTimeout(forceKillTimer);
          forceKillTimer = undefined;
        }
        if (reapPollTimer) {
          clearTimeout(reapPollTimer);
          reapPollTimer = undefined;
        }
        signal?.removeEventListener('abort', onAbort);
        resolveResult(res);
      };

      const waitForProcessGroupExit = (
        res: {
          status: number | null;
          stdout: string;
          stderr: string;
          timedOut: boolean;
          error?: Error;
        },
        deadlineMs: number,
      ) => {
        if (settled) return;
        if (!isProcessGroupAlive() || Date.now() >= deadlineMs) {
          if (isProcessGroupAlive()) {
            sendSignalToTree('SIGKILL');
          }
          finish(res);
          return;
        }
        reapPollTimer = setTimeout(() => {
          reapPollTimer = undefined;
          waitForProcessGroupExit(res, deadlineMs);
        }, 20);
        reapPollTimer.unref();
      };

      const killChild = () => {
        terminating = true;
        sendSignalToTree('SIGTERM');
        if (!forceKillTimer) {
          forceKillTimer = setTimeout(() => {
            forceKillTimer = undefined;
            sendSignalToTree('SIGKILL');
          }, 200);
          forceKillTimer.unref();
        }
      };

      const onAbort = () => {
        killChild();
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      const timer = setTimeout(() => {
        timedOut = true;
        killChild();
      }, timeoutMs);

      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (stdout.length < maxBytes) stdout += chunk.slice(0, maxBytes - stdout.length);
      });
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (chunk: string) => {
        if (stderr.length < maxBytes) stderr += chunk.slice(0, maxBytes - stderr.length);
      });
      child.on('error', (error) => {
        finish({ status: null, stdout, stderr, timedOut, error });
      });
      child.on('close', (code) => {
        const res = { status: code, stdout, stderr, timedOut };
        // If the group leader exited quickly after SIGTERM while detached/SIGTERM-ignoring
        // descendants are still alive in the process group, keep the SIGKILL timer active
        // and wait until the entire process group is gone (ESRCH) before resolving.
        if (terminating && isProcessGroupAlive()) {
          waitForProcessGroupExit(res, Date.now() + 2000);
          return;
        }
        finish(res);
      });
    });

  return {
    get strategy(): IsolationStrategy {
      return currentStrategy;
    },
    rootDir,
    homeDir,
    workDir,
    resolveSafePath(relPath: string): string {
      return assertPathInsideRoot(workDir, relPath);
    },
    runCommand(command, args, cmdOptions = {}) {
      const timeout = cmdOptions.timeoutMs ?? 60_000;
      const env = makeSafeEnv(cmdOptions.env);
      if (currentStrategy === 'bwrap') {
        const result = spawnSync('bwrap', buildBwrapArgs(command, args), {
          cwd: workDir,
          env,
          encoding: 'utf8',
          timeout,
          maxBuffer: 4 * 1024 * 1024,
        });
        const bwrapInitFailed =
          result.error !== undefined ||
          (result.status !== 0 && (result.stderr ?? '').includes('bwrap:'));
        if (!bwrapInitFailed) {
          return {
            status: result.status,
            stdout: result.stdout ?? '',
            stderr: result.stderr ?? '',
            timedOut: false,
            effectiveStrategy: 'bwrap',
          };
        }
        if (options.strictIsolation) {
          throw new Error(
            `Strict bwrap execution failed: ${result.stderr || result.error?.message}`,
          );
        }
        // Honestly downgrade strategy so telemetry never claims bwrap when downgraded.
        currentStrategy = 'temp-home-jailed';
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
        effectiveStrategy: 'temp-home-jailed',
      };
    },
    async runCommandAsync(command, args, cmdOptions = {}) {
      const timeout = cmdOptions.timeoutMs ?? 60_000;
      const env = makeSafeEnv(cmdOptions.env);
      if (currentStrategy === 'bwrap') {
        const result = await spawnAsync(
          'bwrap',
          buildBwrapArgs(command, args),
          env,
          timeout,
          cmdOptions.signal,
        );
        const bwrapInitFailed =
          result.error !== undefined || (result.status !== 0 && result.stderr.includes('bwrap:'));
        if (!bwrapInitFailed) {
          return {
            status: result.status,
            stdout: result.stdout,
            stderr: result.stderr,
            timedOut: result.timedOut,
            effectiveStrategy: 'bwrap',
          };
        }
        if (options.strictIsolation) {
          throw new Error(
            `Strict bwrap execution failed: ${result.stderr || result.error?.message}`,
          );
        }
        currentStrategy = 'temp-home-jailed';
      }

      const fallback = await spawnAsync(command, args, env, timeout, cmdOptions.signal);
      return {
        status: fallback.status,
        stdout: fallback.stdout,
        stderr: fallback.stderr,
        timedOut: fallback.timedOut,
        effectiveStrategy: 'temp-home-jailed',
      };
    },
    cleanup(): void {
      rmSync(rootDir, { recursive: true, force: true });
    },
  };
}
