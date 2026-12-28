import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, readdirSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir as osHomedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { RuntimeLocalEnvironment } from './runtime-catalog.ts';

const CLI_BINARIES: Readonly<Record<string, string>> = {
  codex: 'codex',
  claude: 'claude',
  agy: 'agy',
  pi: 'pi',
  zcode: 'zcode',
  gemini: 'gemini',
  opencode: 'opencode',
};

const AGY_APP_HOME_MARKERS = [
  'brain',
  'conversations',
  'code_tracker',
  'daemon',
  'user_settings.pb',
] as const;

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 1_500;
const DEFAULT_KILL_GRACE_MS = 200;
const MAX_CAPTURE_BYTES = 64 * 1024;
const VERSION_PATTERN = /\b\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b/;

export interface RuntimeLocalProberOptions {
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  timeoutMs?: number;
  killGraceMs?: number;
  platform?: NodeJS.Platform;
  homedir?: string;
  now?: () => number;
  onDiagnostic?: (event: string, fields: Record<string, unknown>) => void;
  /** Test seam: override temp dir creation for fail-closed tests. */
  createIsolatedDir?: () => string;
}

export interface RuntimeLocalProber {
  probe(runtimeId: string): Promise<RuntimeLocalEnvironment | undefined>;
  invalidate(): void;
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === 'win32') return true;
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findExecutableInPath(
  binary: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  const pathValue = env.PATH ?? env.Path ?? '';
  if (!pathValue) return undefined;
  const dirs = pathValue.split(platform === 'win32' ? ';' : delimiter).filter(Boolean);
  const exts =
    platform === 'win32'
      ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM')
          .split(';')
          .map((item) => item.trim())
          .filter(Boolean)
      : [''];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, platform === 'win32' ? `${binary}${ext}` : binary);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function extractVersion(output: string): string | undefined {
  const firstLine = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return undefined;
  const matched = VERSION_PATTERN.exec(firstLine);
  return matched ? matched[0] : undefined;
}

type ProbeOutcome =
  | { kind: 'ok'; version?: string }
  | { kind: 'failed'; reason: string }
  | { kind: 'unknown'; reason: string };

async function runVersionProbe(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  killGraceMs: number,
  platform: NodeJS.Platform,
  createIsolatedDir: () => string,
  onDiagnostic?: (event: string, fields: Record<string, unknown>) => void,
): Promise<ProbeOutcome> {
  let isolatedDir: string;
  try {
    isolatedDir = createIsolatedDir();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    onDiagnostic?.('mkdtemp_failed', { error: reason });
    return { kind: 'unknown', reason: 'isolated_dir_failed' };
  }

  const isolatedEnv: NodeJS.ProcessEnv = {
    PATH: env.PATH ?? env.Path ?? '',
    ...(env.PATHEXT && { PATHEXT: env.PATHEXT }),
    ...(env.SystemRoot && { SystemRoot: env.SystemRoot }),
    HOME: isolatedDir,
    USERPROFILE: isolatedDir,
    XDG_CONFIG_HOME: isolatedDir,
    XDG_STATE_HOME: isolatedDir,
    XDG_CACHE_HOME: isolatedDir,
    NO_COLOR: '1',
  };

  try {
    return await new Promise<ProbeOutcome>((resolve) => {
      const useProcessGroup = platform !== 'win32';
      const child = spawn(binaryPath, ['--version'], {
        cwd: isolatedDir,
        env: isolatedEnv,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: useProcessGroup,
        windowsHide: true,
        ...(platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath) ? { shell: true } : {}),
      });

      let settled = false;
      let timedOut = false;
      let capturedBytes = 0;
      const chunks: Buffer[] = [];
      let killTimer: NodeJS.Timeout | undefined;
      let reapTimer: NodeJS.Timeout | undefined;

      const killTree = (signal: NodeJS.Signals) => {
        if (useProcessGroup && child.pid) {
          try {
            process.kill(-child.pid, signal);
            return;
          } catch {
            /* process group may have already exited; fall back to direct child signal */
          }
        }
        if (platform === 'win32' && signal === 'SIGKILL' && child.pid) {
          try {
            const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
              env: isolatedEnv,
              stdio: 'ignore',
              windowsHide: true,
            });
            killer.on('error', (error) => {
              onDiagnostic?.('taskkill_failed', { error: error.message });
            });
            killer.unref();
          } catch (error) {
            onDiagnostic?.('taskkill_failed', {
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        try {
          child.kill(signal);
        } catch {
          /* process may have already exited */
        }
      };

      const appendChunk = (chunk: Buffer) => {
        if (capturedBytes >= MAX_CAPTURE_BYTES) return;
        const remaining = MAX_CAPTURE_BYTES - capturedBytes;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        capturedBytes += slice.length;
      };
      child.stdout?.on('data', appendChunk);
      child.stderr?.on('data', appendChunk);

      const finish = (outcome: ProbeOutcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(softTimer);
        if (killTimer) clearTimeout(killTimer);
        if (reapTimer) clearTimeout(reapTimer);
        resolve(outcome);
      };

      const softTimer = setTimeout(() => {
        timedOut = true;
        killTree('SIGTERM');
        killTimer = setTimeout(() => {
          if (settled) return;
          // Even if the launcher already exited, descendants in its process group may still
          // hold stdout/stderr open and ignore SIGTERM. Unconditionally SIGKILL the group.
          killTree('SIGKILL');
          child.stdout?.destroy();
          child.stderr?.destroy();
          reapTimer = setTimeout(() => {
            finish({ kind: 'failed', reason: 'timeout' });
          }, killGraceMs);
          reapTimer.unref();
        }, killGraceMs);
        killTimer.unref();
      }, timeoutMs);
      softTimer.unref();

      child.once('error', (error) => {
        if (child.pid === undefined) {
          finish({ kind: 'failed', reason: error.message });
        }
      });

      child.once('close', (code, signal) => {
        if (timedOut || signal !== null || code !== 0) {
          finish({
            kind: 'failed',
            reason: timedOut ? 'timeout' : signal ? `signal:${signal}` : `exit:${String(code)}`,
          });
          return;
        }
        const combined = Buffer.concat(chunks).toString('utf8');
        finish({ kind: 'ok', version: extractVersion(combined) });
      });
    });
  } finally {
    try {
      await rm(isolatedDir, { recursive: true, force: true });
    } catch (error) {
      onDiagnostic?.('cleanup_failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function hasValidAgyAppHome(dir: string): boolean {
  try {
    if (!statSync(dir).isDirectory()) return false;
    return AGY_APP_HOME_MARKERS.some((marker) => existsSync(join(dir, marker)));
  } catch {
    return false;
  }
}

function hasValidDesktopBundle(target: string, platform: NodeJS.Platform): boolean {
  try {
    const st = statSync(target);
    if (!st.isDirectory()) return false;
    if (platform === 'darwin') {
      return existsSync(join(target, 'Contents'));
    }
    return readdirSync(target).length > 0;
  } catch {
    return false;
  }
}

function probeAgyApp(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): RuntimeLocalEnvironment {
  const dataHome = env.PIER_AGY_APP_HOME?.trim() || join(home, '.gemini', 'antigravity');
  if (dataHome && hasValidAgyAppHome(dataHome)) {
    return {
      status: 'ready',
      summary: 'Local desktop app detected',
      summaryZh: '本机已就绪',
    };
  }

  const appBundles: string[] = [];
  if (platform === 'darwin') {
    appBundles.push('/Applications/Antigravity.app', join(home, 'Applications', 'Antigravity.app'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) appBundles.push(join(localAppData, 'Programs', 'Antigravity'));
  } else {
    appBundles.push('/usr/share/antigravity');
  }

  for (const target of appBundles) {
    if (target && hasValidDesktopBundle(target, platform)) {
      return {
        status: 'ready',
        summary: 'Local desktop app detected',
        summaryZh: '本机已就绪',
      };
    }
  }
  return {
    status: 'missing',
    summary: 'Local desktop app not detected',
    summaryZh: '未检测到本机应用',
    hint: 'Install Antigravity desktop app locally before installing this runtime.',
    hintZh: '请先在本机安装对应桌面应用后再安装此运行时',
  };
}

export function createRuntimeLocalProber(
  options: RuntimeLocalProberOptions = {},
): RuntimeLocalProber {
  const env = options.env ?? process.env;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? osHomedir();
  const now = options.now ?? (() => Date.now());
  const onDiagnostic = options.onDiagnostic;
  const createIsolatedDir =
    options.createIsolatedDir ?? (() => mkdtempSync(join(tmpdir(), 'pier-rt-probe-')));

  const cache = new Map<string, { value: RuntimeLocalEnvironment; expiresAt: number }>();
  const inFlight = new Map<string, Promise<RuntimeLocalEnvironment | undefined>>();
  let generation = 0;

  async function probeUncached(runtimeId: string): Promise<RuntimeLocalEnvironment | undefined> {
    if (runtimeId === 'agy-app') {
      return probeAgyApp(env, platform, home);
    }
    const binary = CLI_BINARIES[runtimeId];
    if (!binary) return undefined;
    const binaryPath = findExecutableInPath(binary, env, platform);
    if (!binaryPath) {
      return {
        status: 'missing',
        summary: 'Local CLI not detected',
        summaryZh: '未检测到本机 CLI',
        hint: 'Install the corresponding CLI locally before installing this runtime.',
        hintZh: '请先在本机安装对应 CLI 后再安装此运行时',
      };
    }
    const result = await runVersionProbe(
      binaryPath,
      env,
      timeoutMs,
      killGraceMs,
      platform,
      createIsolatedDir,
      onDiagnostic,
    );
    if (result.kind === 'unknown') {
      return {
        status: 'unknown',
        summary: 'Unable to probe local CLI environment',
        summaryZh: '无法完成本机 CLI 探测',
        hint: 'Check temporary directory permissions and try again.',
        hintZh: '请检查本机临时目录权限后重试',
      };
    }
    if (result.kind === 'failed') {
      return {
        status: 'incompatible',
        summary: 'Local CLI probe failed',
        summaryZh: '本机 CLI 探测异常',
        hint: 'Upgrade or repair the local CLI before installing this runtime.',
        hintZh: '建议先升级或修复本机 CLI 后再安装此运行时',
      };
    }
    return {
      status: 'ready',
      ...(result.version && { detectedVersion: result.version }),
      summary: result.version ? `Local CLI ready (${result.version})` : 'Local CLI ready',
      summaryZh: result.version ? `本机已就绪 (${result.version})` : '本机已就绪',
    };
  }

  return {
    async probe(runtimeId: string): Promise<RuntimeLocalEnvironment | undefined> {
      const ts = now();
      const cached = cache.get(runtimeId);
      if (cached && cached.expiresAt > ts) {
        return cached.value;
      }
      const existing = inFlight.get(runtimeId);
      if (existing) return existing;

      const gen = generation;
      const promise = probeUncached(runtimeId)
        .then((value) => {
          if (value && gen === generation) {
            cache.set(runtimeId, { value, expiresAt: now() + ttlMs });
          }
          return value;
        })
        .finally(() => {
          if (inFlight.get(runtimeId) === promise) {
            inFlight.delete(runtimeId);
          }
        });
      inFlight.set(runtimeId, promise);
      return promise;
    },
    invalidate() {
      generation += 1;
      cache.clear();
    },
  };
}
