import type { ChildProcess } from 'node:child_process';

export type HeadlessReason = 'ssh-session' | 'no-display';

export type BrowserLaunchResult =
  | { readonly opened: true }
  | { readonly opened: false; readonly reason: 'ssh-session' }
  | { readonly opened: false; readonly reason: 'no-display' }
  | {
      readonly opened: false;
      readonly reason: 'spawn-error';
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly opened: false;
      readonly reason: 'launch-failed';
      readonly exitCode: number | null;
      readonly signal: NodeJS.Signals | null;
    };

export type BrowserLaunchFailure = Exclude<BrowserLaunchResult, { readonly opened: true }>;

export interface OpenBrowserOptions {
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly settleMs?: number;
  readonly launch?: (
    url: string,
    platform: NodeJS.Platform,
    env: NodeJS.ProcessEnv,
  ) => Promise<ChildProcess>;
}

const DEFAULT_SETTLE_MS = 500;

export function isSshSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.SSH_CONNECTION?.trim() || env.SSH_TTY?.trim() || env.SSH_CLIENT?.trim());
}

export function hasLinuxGraphicalSession(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

export function isWslEnvironment(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return platform === 'linux' && Boolean(env.WSL_DISTRO_NAME?.trim() || env.WSL_INTEROP?.trim());
}

export function detectHeadlessReason(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): HeadlessReason | undefined {
  if (isSshSession(env)) return 'ssh-session';
  if (
    platform !== 'darwin' &&
    platform !== 'win32' &&
    !hasLinuxGraphicalSession(env) &&
    !isWslEnvironment(platform, env)
  ) {
    return 'no-display';
  }
  return undefined;
}

function unrefChildHandles(child: ChildProcess): void {
  child.unref();
  for (const stream of [child.stdin, child.stdout, child.stderr]) {
    if (stream && 'unref' in stream && typeof stream.unref === 'function') {
      stream.unref();
    }
  }
}

function extractErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && code.trim()) return code.trim();
  }
  return undefined;
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  return 'spawn failed';
}

export function resolveOpenOptions(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): { readonly app: { readonly name: 'xdg-open' } } | undefined {
  if (platform === 'darwin' || platform === 'win32' || isWslEnvironment(platform, env)) {
    return undefined;
  }
  // On non-WSL Linux/POSIX, invoke `xdg-open` from PATH so missing openers fail with ENOENT
  // and environment-provided launchers are respected consistently.
  return { app: { name: 'xdg-open' } };
}

async function defaultLaunchBrowser(
  url: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<ChildProcess> {
  const { default: open } = await import('open');
  const openOptions = resolveOpenOptions(platform, env);
  return openOptions ? await open(url, openOptions) : await open(url);
}

function awaitLaunchSettle(child: ChildProcess, settleMs: number): Promise<BrowserLaunchResult> {
  if (child.exitCode !== null || child.signalCode !== null) {
    unrefChildHandles(child);
    if (child.exitCode === 0 && child.signalCode === null) {
      return Promise.resolve({ opened: true });
    }
    return Promise.resolve({
      opened: false,
      reason: 'launch-failed',
      exitCode: child.exitCode,
      signal: child.signalCode,
    });
  }

  return new Promise<BrowserLaunchResult>((resolve) => {
    let settled = false;
    const finish = (result: BrowserLaunchResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off('exit', onExit);
      child.off('error', onError);
      unrefChildHandles(child);
      resolve(result);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      if (code === 0 && signal === null) {
        finish({ opened: true });
      } else {
        finish({ opened: false, reason: 'launch-failed', exitCode: code, signal });
      }
    };
    const onError = (error: Error) => {
      finish({
        opened: false,
        reason: 'spawn-error',
        code: extractErrorCode(error),
        message: extractErrorMessage(error),
      });
    };
    // Optimistically treat a launcher still alive after settleMs as an active foreground browser
    // (e.g. xdg-open waiting on a freshly started browser) instead of blocking the CLI indefinitely.
    const timer = setTimeout(() => {
      finish({ opened: true });
    }, settleMs);

    child.once('exit', onExit);
    child.once('error', onError);
  });
}

export async function openUrlInBrowser(
  url: string,
  options: OpenBrowserOptions = {},
): Promise<BrowserLaunchResult> {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const headlessReason = detectHeadlessReason(platform, env);
  if (headlessReason) {
    return { opened: false, reason: headlessReason };
  }

  const launcher = options.launch ?? defaultLaunchBrowser;
  let child: ChildProcess;
  try {
    child = await launcher(url, platform, env);
  } catch (error) {
    return {
      opened: false,
      reason: 'spawn-error',
      code: extractErrorCode(error),
      message: extractErrorMessage(error),
    };
  }

  const settleMs = Math.max(0, options.settleMs ?? DEFAULT_SETTLE_MS);
  return await awaitLaunchSettle(child, settleMs);
}

export function formatSshPortForwardHint(port: number): string {
  return `提示：检测到 SSH 远程会话，在本地浏览器打开前请先将 ${port} 端口转发到本地（ssh -N -L ${port}:127.0.0.1:${port} <user>@<host>）或开启 IDE 端口转发；也可改用 pier expose tailscale + pier open --tailscale --print。`;
}

function formatLaunchFailureDetail(
  failure: Exclude<BrowserLaunchFailure, { reason: HeadlessReason }>,
): string {
  if (failure.reason === 'spawn-error') {
    if (failure.code === 'ENOENT') return '未找到浏览器打开命令';
    return failure.code ? `启动失败: ${failure.code}` : '启动失败';
  }
  if (failure.exitCode !== null) return `退出码 ${failure.exitCode}`;
  if (failure.signal !== null) return `信号 ${failure.signal}`;
  return '启动失败';
}

export function formatBrowserFallbackHint(
  failure: BrowserLaunchFailure,
  context: {
    readonly port: number;
    readonly isLoopback: boolean;
  },
): string {
  const { port, isLoopback } = context;
  if (failure.reason === 'ssh-session') {
    if (isLoopback) {
      return `提示：检测到 SSH 远程会话，未尝试在远端打开浏览器，已直接输出登录链接；在本地浏览器打开前请先将 ${port} 端口转发到本地（ssh -N -L ${port}:127.0.0.1:${port} <user>@<host>）或开启 IDE 端口转发，也可改用 pier expose tailscale + pier open --tailscale --print。`;
    }
    return '提示：检测到 SSH 远程会话，未尝试在远端打开浏览器，已直接输出登录链接，请复制到本地浏览器打开。';
  }
  if (failure.reason === 'no-display') {
    if (isLoopback) {
      return `提示：未检测到图形桌面环境（DISPLAY/WAYLAND_DISPLAY），已直接输出登录链接；如在远端或容器内运行，请先将 ${port} 端口转发到本地（ssh -N -L ${port}:127.0.0.1:${port} <user>@<host>）后在本地浏览器打开。`;
    }
    return '提示：未检测到图形桌面环境（DISPLAY/WAYLAND_DISPLAY），已直接输出登录链接，请复制到浏览器打开。';
  }
  const detail = formatLaunchFailureDetail(failure);
  if (isLoopback) {
    return `提示：无法自动打开图形浏览器（${detail}），已直接输出登录链接；如在 SSH 开发机或容器内运行，请先将 ${port} 端口转发到本地（ssh -N -L ${port}:127.0.0.1:${port} <user>@<host>）后在本地浏览器打开。`;
  }
  return `提示：无法自动打开图形浏览器（${detail}），已直接输出登录链接，请复制到浏览器打开。`;
}
