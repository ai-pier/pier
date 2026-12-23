import { execFile, type ExecFileOptions } from 'node:child_process';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export const DEFAULT_NPM_INSTALL_TIMEOUT_MS = 300_000;
const MIN_NPM_INSTALL_TIMEOUT_MS = 100;
const MAX_NPM_INSTALL_TIMEOUT_MS = 1_800_000;

export type NpmRunner = (
  args: string[],
  options: ExecFileOptions,
) => Promise<{ stdout: string; stderr: string }>;

export type NpmInstallKind = 'runtime' | 'plugin' | 'provider-extension';

// Invoke npm.cmd's JS entry with the same Node as Pier. Registry URLs, package
// paths and other user input must never be interpreted by cmd.exe.
export function runNpm(args: string[], options: ExecFileOptions) {
  const opts = { ...options, windowsHide: true, encoding: 'utf8' as const };
  if (process.platform !== 'win32') return run('npm', args, opts);
  const npm = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  return run(process.execPath, [npm, ...args], opts);
}

export function resolveNpmInstallTimeoutMs(opts: {
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  envKeys?: readonly string[];
}): number {
  if (
    typeof opts.timeoutMs === 'number' &&
    Number.isInteger(opts.timeoutMs) &&
    opts.timeoutMs >= MIN_NPM_INSTALL_TIMEOUT_MS &&
    opts.timeoutMs <= MAX_NPM_INSTALL_TIMEOUT_MS
  ) {
    return opts.timeoutMs;
  }
  for (const key of opts.envKeys ?? []) {
    const raw = opts.env?.[key]?.trim();
    if (!raw) continue;
    const parsed = Number(raw);
    if (
      Number.isInteger(parsed) &&
      parsed >= MIN_NPM_INSTALL_TIMEOUT_MS &&
      parsed <= MAX_NPM_INSTALL_TIMEOUT_MS
    ) {
      return parsed;
    }
  }
  return DEFAULT_NPM_INSTALL_TIMEOUT_MS;
}

export function redactSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(
      /(authorization["']?\s*[:=]\s*["']?(?:(?:bearer|basic|token)\s+)?)[^\s'",;}]+/gi,
      '$1<redacted>',
    )
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>')
    .replace(
      /((?:_authToken|_auth|_password|password|passwd|auth_token|access_token|token|secret|api[_-]?key|x-api-key|x-auth-token)["']?\s*[:=]\s*["']?)[^\s'",;&}]+/gi,
      '$1<redacted>',
    )
    .replace(
      /([?&](?:token|access_token|auth|key|password|secret|sig|signature)=)[^&\s'"]+/gi,
      '$1<redacted>',
    )
    .replace(
      /\b(?:npm_[A-Za-z0-9]{10,}|gh[pousr]_[A-Za-z0-9]{10,}|glpat-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{10,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,})\b/g,
      '<redacted>',
    );
}

export function sanitizeRegistryUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error('Invalid registry URL: ' + redactSecrets(raw));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Registry URL must use http:// or https://');
  }
  parsed.username = '';
  parsed.password = '';
  return parsed.href;
}

export function summarizeNpmStderr(raw: string): string {
  if (!raw.trim()) return '';
  const redacted = redactSecrets(raw);
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^Command failed:\s/i.test(line) &&
        !/^npm (?:notice|warn)\b/i.test(line) &&
        !/^A complete log of this run can be found in:/i.test(line),
    );
  const npmErrorLines = lines.filter((line) => /^npm (?:error|ERR!)\b/i.test(line));
  const diagnosticLines = npmErrorLines.length
    ? npmErrorLines
    : lines.filter((line) =>
        /\b(?:E401|E403|E404|ETIMEDOUT|ESOCKETTIMEDOUT|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ERR_SOCKET_TIMEOUT|ENEEDAUTH|ETARGET|EACCES|ENOSPC)\b|\bError:/i.test(
          line,
        ),
      );
  const selected = (diagnosticLines.length ? diagnosticLines : lines).slice(0, 6);
  const joined = selected.join(' | ');
  return joined.length > 420 ? joined.slice(0, 417) + '...' : joined;
}

function formatTimeoutDuration(timeoutMs: number): string {
  return timeoutMs % 1000 === 0 ? `${timeoutMs / 1000}s` : `${(timeoutMs / 1000).toFixed(1)}s`;
}

function installKindMetadata(kind: NpmInstallKind): { label: string; contract: string } {
  switch (kind) {
    case 'runtime':
      return { label: 'Runtime install', contract: 'RuntimeExtension v1 export' };
    case 'plugin':
      return { label: 'Plugin install', contract: 'PierPlugin v1 export' };
    case 'provider-extension':
      return { label: 'Provider extension install', contract: 'ProviderExtension v1 export' };
  }
}

export function formatNpmInstallError(params: {
  kind: NpmInstallKind;
  source: string;
  registry?: string;
  timeoutMs: number;
  error: unknown;
}): string {
  const errObj = params.error as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
    code?: unknown;
    killed?: unknown;
    signal?: unknown;
  };
  const stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : '';
  const stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : '';
  const message = typeof errObj?.message === 'string' ? errObj.message : String(params.error ?? '');
  const exitCode = typeof errObj?.code === 'number' ? errObj.code : undefined;
  const combined = `${stderr}\n${stdout}\n${message}`;
  const summary =
    summarizeNpmStderr(stderr) || summarizeNpmStderr(stdout) || summarizeNpmStderr(message);
  const safeSource = redactSecrets(params.source);
  const rawRegistry = params.registry?.trim();
  let safeRegistry: string | undefined;
  if (rawRegistry) {
    try {
      safeRegistry = sanitizeRegistryUrl(rawRegistry);
    } catch {
      safeRegistry = redactSecrets(rawRegistry);
    }
  }
  const registryInfo = safeRegistry ? `registry ${safeRegistry}` : 'default npm registry';
  const timeoutText = formatTimeoutDuration(params.timeoutMs);
  const { label, contract } = installKindMetadata(params.kind);
  const detailsSuffix = summary ? ` Details: ${summary}` : '';

  if (
    /\bE401\b|\bE403\b|401 Unauthorized|403 Forbidden|Unable to authenticate|\bENEEDAUTH\b|need auth/i.test(
      combined,
    )
  ) {
    return (
      `${label} failed for ${safeSource} (${registryInfo}): registry authentication failed (401/403). ` +
      `Check npm login / .npmrc credentials.` +
      detailsSuffix
    );
  }
  if (/\bE404\b|404 Not Found|is not in this registry/i.test(combined)) {
    return (
      `${label} failed for ${safeSource} (${registryInfo}): package not found (404). ` +
      `Check package name, version, and --registry.` +
      detailsSuffix
    );
  }
  if (Boolean(errObj?.killed) || errObj?.signal === 'SIGKILL' || errObj?.signal === 'SIGTERM') {
    return (
      `${label} failed for ${safeSource} (${registryInfo}): install timeout after ${timeoutText}. ` +
      `Check network connectivity, proxy settings, or try a faster --registry.` +
      detailsSuffix
    );
  }
  if (
    errObj?.code === 'ETIMEDOUT' ||
    /\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNRESET\b|\bERR_SOCKET_TIMEOUT\b|network timeout|fetch failed|timed out/i.test(
      combined,
    )
  ) {
    return (
      `${label} failed for ${safeSource} (${registryInfo}): network timeout or registry unreachable (timeout limit ${timeoutText}). ` +
      `Check network connectivity and proxy settings.` +
      detailsSuffix
    );
  }
  const exitSuffix = exitCode !== undefined ? ` (exit code ${exitCode})` : '';
  return summary
    ? `${label} failed for ${safeSource} (${registryInfo})${exitSuffix}. Details: ${summary}`
    : `${label} failed for ${safeSource} (${registryInfo})${exitSuffix}. Check package, registry, and ${contract}.`;
}
