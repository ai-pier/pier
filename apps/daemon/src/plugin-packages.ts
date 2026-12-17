import { runNpm } from './npm-command.ts';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { PluginManifestEntry } from './plugins.ts';
import { NPM_SPEC_PATTERN, resolvePackageEntry, splitNpmSpec } from './runtimes.ts';

const defaultInstallTimeoutMs = 120_000;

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

export function redactSecrets(text: string): string {
  return text
    .replace(/(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/(https?:\/\/)([^@\s/]+)@/gi, '$1<redacted>@')
    .replace(/(authorization\s*[:=]\s*(?:bearer|basic|token)\s+)[^\s'",;]+/gi, '$1<redacted>')
    .replace(/(\bbearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1<redacted>')
    .replace(
      /((?:_authToken|_auth|_password|password|passwd|auth_token|access_token|token|secret|api[_-]?key)\s*[:=]\s*)[^\s'",;&]+/gi,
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

function summarizeNpmStderr(raw: string): string {
  const redacted = redactSecrets(raw);
  const lines = redacted
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(
      (line) =>
        line.length > 0 &&
        !/^npm (?:notice|warn)\b/i.test(line) &&
        !/^A complete log of this run can be found in:/i.test(line),
    );
  const errorLines = lines.filter((line) => /^npm (?:error|ERR!)\b/i.test(line));
  const selected = (errorLines.length ? errorLines : lines).slice(0, 6);
  const joined = selected.join(' | ');
  return joined.length > 420 ? joined.slice(0, 417) + '...' : joined;
}

function formatNpmInstallError(
  source: string,
  registry: string | undefined,
  error: unknown,
): string {
  const errObj = error as {
    stderr?: unknown;
    stdout?: unknown;
    message?: unknown;
    code?: unknown;
    killed?: unknown;
  };
  const stderr = typeof errObj?.stderr === 'string' ? errObj.stderr : '';
  const stdout = typeof errObj?.stdout === 'string' ? errObj.stdout : '';
  const message = typeof errObj?.message === 'string' ? errObj.message : String(error ?? '');
  const combined = `${stderr}\n${stdout}\n${message}`;
  const summary = summarizeNpmStderr(stderr || stdout || message);
  const safeSource = redactSecrets(source);
  const safeRegistry = registry ? sanitizeRegistryUrl(registry) : undefined;
  const regSuffix = safeRegistry ? ` (${safeRegistry})` : '';

  if (
    /\bE401\b|\bE403\b|401 Unauthorized|403 Forbidden|Unable to authenticate|\bENEEDAUTH\b|need auth/i.test(
      combined,
    )
  ) {
    return (
      `Plugin install failed for ${safeSource}: private registry authentication failed (401/403)${regSuffix}. ` +
      `Check npm login / .npmrc credentials.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  if (/\bE404\b|404 Not Found|is not in this registry/i.test(combined)) {
    return (
      `Plugin install failed for ${safeSource}: package not found (404)${regSuffix}. ` +
      `Check package name, version, and --registry.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  if (
    Boolean(errObj?.killed) ||
    errObj?.code === 'ETIMEDOUT' ||
    /\bETIMEDOUT\b|\bESOCKETTIMEDOUT\b|\bECONNREFUSED\b|\bENOTFOUND\b|\bEAI_AGAIN\b|\bECONNRESET\b|\bERR_SOCKET_TIMEOUT\b|network timeout|fetch failed|timed out/i.test(
      combined,
    )
  ) {
    return (
      `Plugin install failed for ${safeSource}: network timeout or registry unreachable${regSuffix}. ` +
      `Check network connectivity and proxy settings.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  return (
    `Plugin install failed for ${safeSource}${regSuffix}. Check package, registry and PierPlugin v1 export.` +
    (summary ? ` Details: ${summary}` : '')
  );
}

function resolveInstallTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = env.PIER_PLUGIN_INSTALL_TIMEOUT_MS?.trim();
  if (!raw) return defaultInstallTimeoutMs;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 600_000) return parsed;
  return defaultInstallTimeoutMs;
}

async function canonicalCleanupPath(target: string): Promise<string> {
  const abs = await realpath(target).catch(() => resolve(target));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

export async function cleanupUnusedInstallDirs(
  state: string,
  entries: readonly PluginManifestEntry[],
): Promise<string[]> {
  const root = join(state, 'plugin-packages');
  if (!existsSync(root)) return [];
  const rootAbs = await realpath(root).catch(() => resolve(root));
  const activeModules = await Promise.all(
    entries.map((entry) => canonicalCleanupPath(entry.module)),
  );
  const dirents = await readdir(rootAbs, { withFileTypes: true });
  const removed: string[] = [];
  for (const dirent of dirents) {
    if (!dirent.isDirectory() || dirent.isSymbolicLink() || !dirent.name.startsWith('install-')) {
      continue;
    }
    const installDir = resolve(rootAbs, dirent.name);
    const installCanonical = await canonicalCleanupPath(installDir);
    const inUse = activeModules.some((mod) => {
      const rel = relative(installCanonical, mod);
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
    });
    if (!inUse) {
      await rm(installDir, { recursive: true, force: true });
      removed.push(installDir);
    }
  }
  return removed;
}

export async function installPackage<T>(
  state: string,
  source: string,
  opts: { registry?: string; env?: NodeJS.ProcessEnv },
  register: (entry: PluginManifestEntry) => Promise<T>,
): Promise<T> {
  const root = join(state, 'plugin-packages');
  await mkdir(root, { recursive: true, mode: 0o700 });
  // Isolate each install so a failed upgrade cannot replace a registered module.
  const dir = await mkdtemp(join(root, 'install-'));
  const env = opts.env ?? process.env;
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}');
    try {
      await runNpm(
        [
          'install',
          '--prefix',
          dir,
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--save-exact',
          ...(opts.registry ? ['--registry', opts.registry] : []),
          source,
        ],
        {
          cwd: dir,
          env,
          maxBuffer: 10 * 1024 * 1024,
          timeout: resolveInstallTimeoutMs(env),
        },
      );
    } catch (npmError) {
      throw new Error(formatNpmInstallError(source, opts.registry, npmError));
    }
    const names = Object.keys(
      JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')).dependencies ?? {},
    );
    if (names.length !== 1 || !NPM_SPEC_PATTERN.test(names[0])) {
      throw new Error(
        'Plugin install failed for ' +
          redactSecrets(source) +
          '. Installed package manifest must declare a single valid dependency.',
      );
    }
    if (!isAbsolute(source) && names[0] !== splitNpmSpec(source).name)
      throw new Error('Installed package name does not match request');
    const root = await realpath(join(dir, 'node_modules', names[0]));
    const module = await realpath(await resolvePackageEntry(root));
    const rel = relative(root, module);
    if (isAbsolute(rel) || rel.startsWith('..')) throw new Error('Plugin entry outside package');
    return await register({ module, source });
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error instanceof Error
      ? error
      : new Error(
          'Plugin install failed for ' +
            redactSecrets(source) +
            '. Check package, registry and PierPlugin v1 export.',
        );
  }
}
