import { execFile } from 'node:child_process';
import { accessSync, constants, existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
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

const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 1_500;
const VERSION_PATTERN = /\b\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?\b/;

export interface RuntimeLocalProberOptions {
  env?: NodeJS.ProcessEnv;
  ttlMs?: number;
  timeoutMs?: number;
  platform?: NodeJS.Platform;
  homedir?: string;
  now?: () => number;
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

async function runVersionProbe(
  binaryPath: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  platform: NodeJS.Platform,
): Promise<{ ok: boolean; version?: string }> {
  let isolatedDir: string | undefined;
  try {
    isolatedDir = mkdtempSync(join(tmpdir(), 'pier-rt-probe-'));
  } catch {
    isolatedDir = tmpdir();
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
    return await new Promise<{ ok: boolean; version?: string }>((resolve) => {
      execFile(
        binaryPath,
        ['--version'],
        {
          cwd: isolatedDir,
          env: isolatedEnv,
          timeout: timeoutMs,
          maxBuffer: 64 * 1024,
          windowsHide: true,
          ...(platform === 'win32' && /\.(?:cmd|bat)$/i.test(binaryPath) ? { shell: true } : {}),
        },
        (error, stdout, stderr) => {
          if (error) {
            resolve({ ok: false });
            return;
          }
          const combined = `${stdout ?? ''}\n${stderr ?? ''}`;
          resolve({ ok: true, version: extractVersion(combined) });
        },
      );
    });
  } finally {
    if (isolatedDir && isolatedDir !== tmpdir()) {
      try {
        rmSync(isolatedDir, { recursive: true, force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

function probeAgyApp(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
  home: string,
): RuntimeLocalEnvironment {
  const candidates: string[] = [
    env.PIER_AGY_APP_HOME?.trim() || join(home, '.gemini', 'antigravity'),
  ];
  if (platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app', join(home, 'Applications', 'Antigravity.app'));
  } else if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim();
    if (localAppData) candidates.push(join(localAppData, 'Programs', 'Antigravity'));
  } else {
    candidates.push('/usr/share/antigravity');
  }

  for (const target of candidates) {
    if (target && existsSync(target)) {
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
  const platform = options.platform ?? process.platform;
  const home = options.homedir ?? osHomedir();
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, { value: RuntimeLocalEnvironment; expiresAt: number }>();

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
    const result = await runVersionProbe(binaryPath, env, timeoutMs, platform);
    if (!result.ok) {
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
      const value = await probeUncached(runtimeId);
      if (value) {
        cache.set(runtimeId, { value, expiresAt: ts + ttlMs });
      }
      return value;
    },
    invalidate() {
      cache.clear();
    },
  };
}
