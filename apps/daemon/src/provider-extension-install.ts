import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { PierError } from '@ai-pier/core';
import type { ProviderExtension } from '@ai-pier/core/runtime';
import {
  formatNpmInstallError,
  redactSecrets,
  resolveNpmInstallTimeoutMs,
  runNpm,
  sanitizeRegistryUrl,
  type NpmRunner,
} from './npm-command.ts';
import {
  importProviderExtension,
  providerExtensionsDir,
  readPackageMetadata,
  type ProviderExtensionConfigEntry,
} from './provider-extensions.ts';
import { NPM_SPEC_PATTERN, resolvePackageEntry } from './runtimes.ts';

export interface InstalledProviderTarget {
  modulePath: string;
  extension: ProviderExtension;
  packageName?: string;
  version?: string;
  installDir?: string;
}

export function normalizeRegistryOption(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new PierError('invalid_request', 'Invalid registry URL: empty value', 400);
  }
  try {
    return sanitizeRegistryUrl(trimmed);
  } catch (error) {
    throw new PierError(
      'invalid_request',
      error instanceof Error ? error.message : 'Invalid registry URL',
      400,
    );
  }
}

export function looksLikeLocalPath(target: string): boolean {
  return (
    isAbsolute(target) ||
    target.startsWith('./') ||
    target.startsWith('../') ||
    target.startsWith('.\\') ||
    target.startsWith('..\\') ||
    target === '.' ||
    target === '..' ||
    /\.(?:mjs|cjs|js|ts|tgz|tar\.gz)$/i.test(target)
  );
}

export function isTarballPath(target: string): boolean {
  return /\.(?:tgz|tar\.gz)$/i.test(target);
}

export function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function isDirectManagedChild(managedRoot: string, candidate: string): boolean {
  const rootAbs = resolve(managedRoot);
  const targetAbs = resolve(candidate);
  const rel = relative(rootAbs, targetAbs);
  return Boolean(rel) && !rel.startsWith('..') && !isAbsolute(rel) && !rel.includes(sep);
}

async function isSafeManagedInstallDir(managedRoot: string, candidate: string): Promise<boolean> {
  if (!isDirectManagedChild(managedRoot, candidate)) return false;
  if (!existsSync(managedRoot) || !existsSync(candidate)) return false;
  try {
    const rootStat = await lstat(managedRoot);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    const targetStat = await lstat(candidate);
    if (!targetStat.isDirectory() || targetStat.isSymbolicLink()) return false;
    const realRoot = await realpath(managedRoot);
    const realTarget = await realpath(candidate);
    return isDirectManagedChild(realRoot, realTarget);
  } catch {
    return false;
  }
}

export function resolveManagedDirForEntry(
  managedRoot: string,
  entry: Pick<ProviderExtensionConfigEntry, 'module' | 'installDir'>,
): string | undefined {
  const rootAbs = resolve(managedRoot);
  if (entry.installDir && isDirectManagedChild(rootAbs, entry.installDir)) {
    return resolve(entry.installDir);
  }
  const rel = relative(rootAbs, resolve(entry.module));
  if (!rel || rel.startsWith('..') || isAbsolute(rel)) return undefined;
  const firstSegment = rel.split(sep)[0];
  if (!firstSegment || !firstSegment.startsWith('install-')) return undefined;
  const derived = resolve(rootAbs, firstSegment);
  return isDirectManagedChild(rootAbs, derived) ? derived : undefined;
}

export async function cleanupUnusedProviderExtensionInstallDirs(
  stateDir: string,
  entries: readonly ProviderExtensionConfigEntry[],
  extraCandidateDirs: readonly string[] = [],
): Promise<string[]> {
  const rootAbs = resolve(providerExtensionsDir(stateDir));
  if (!existsSync(rootAbs)) return [];

  const activeModules = entries.map((entry) => resolve(entry.module));
  const activeInstallDirs = new Set(
    entries
      .map((entry) => resolveManagedDirForEntry(rootAbs, entry))
      .filter((dir): dir is string => Boolean(dir)),
  );

  const isInUse = (dirAbs: string) =>
    activeInstallDirs.has(dirAbs) || activeModules.some((mod) => isPathWithin(dirAbs, mod));

  const candidates = new Set<string>();
  for (const extra of extraCandidateDirs) {
    if (isDirectManagedChild(rootAbs, extra)) {
      candidates.add(resolve(extra));
    }
  }
  try {
    const dirents = await readdir(rootAbs, { withFileTypes: true });
    for (const dirent of dirents) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink() || !dirent.name.startsWith('install-')) {
        continue;
      }
      candidates.add(resolve(rootAbs, dirent.name));
    }
  } catch {
    /* ignore unreadable managed root */
  }

  const removed: string[] = [];
  for (const candidate of candidates) {
    if (isInUse(candidate)) continue;
    if (!(await isSafeManagedInstallDir(rootAbs, candidate))) continue;
    await rm(candidate, { recursive: true, force: true });
    removed.push(candidate);
  }
  return removed.sort();
}

export async function installManagedProviderExtension(
  stateDir: string,
  installSpec: string,
  opts: {
    registry?: string;
    env: NodeJS.ProcessEnv;
    installTimeoutMs?: number;
    npmRunner?: NpmRunner;
  },
): Promise<InstalledProviderTarget> {
  const root = providerExtensionsDir(stateDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(root, 0o700);
  const dir = await mkdtemp(join(root, 'install-'));
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const timeoutMs = resolveNpmInstallTimeoutMs({
    timeoutMs: opts.installTimeoutMs,
    env: opts.env,
    envKeys: ['PIER_PROVIDER_EXTENSION_INSTALL_TIMEOUT_MS', 'PIER_PLUGIN_INSTALL_TIMEOUT_MS'],
  });
  const runner = opts.npmRunner ?? runNpm;
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}\n', { mode: 0o600 });
    try {
      await runner(
        [
          'install',
          '--prefix',
          dir,
          '--no-audit',
          '--no-fund',
          '--ignore-scripts',
          '--save-exact',
          ...(opts.registry ? ['--registry', opts.registry] : []),
          installSpec,
        ],
        {
          env: opts.env,
          maxBuffer: 10 * 1024 * 1024,
          timeout: timeoutMs,
          killSignal: 'SIGKILL',
        },
      );
    } catch (npmError) {
      throw new PierError(
        'extension_install_failed',
        formatNpmInstallError({
          kind: 'provider-extension',
          source: installSpec,
          registry: opts.registry,
          timeoutMs,
          error: npmError,
        }),
        500,
      );
    }

    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    const names = Object.keys(manifest.dependencies ?? {});
    if (names.length !== 1 || !NPM_SPEC_PATTERN.test(names[0])) {
      throw new PierError(
        'extension_install_failed',
        `Provider extension install failed for ${redactSecrets(installSpec)}: installed manifest must declare a single valid dependency.`,
        400,
      );
    }

    const pkgName = names[0];
    const pkgDir = join(dir, 'node_modules', ...pkgName.split('/'));
    let modulePath: string;
    try {
      modulePath = await resolvePackageEntry(pkgDir);
    } catch {
      throw new PierError(
        'invalid_extension',
        `代理网关扩展包 ${pkgName} 缺少有效的入口文件（exports/main）。`,
        400,
      );
    }

    const realPkgDir = await realpath(pkgDir);
    const realModulePath = await realpath(modulePath);
    if (!isPathWithin(realPkgDir, realModulePath)) {
      throw new PierError(
        'invalid_extension',
        `代理网关扩展包 ${pkgName} 的入口路径超出包目录范围，已拒绝加载。`,
        400,
      );
    }

    const extension = await importProviderExtension(modulePath);
    const pkgMeta = await readPackageMetadata(pkgDir);
    return {
      modulePath,
      extension,
      packageName: pkgMeta.name ?? pkgName,
      version: pkgMeta.version,
      installDir: resolve(dir),
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    if (error instanceof PierError) throw error;
    throw new PierError(
      'extension_install_failed',
      error instanceof Error
        ? redactSecrets(error.message)
        : `Provider extension install failed for ${redactSecrets(installSpec)}.`,
      500,
    );
  }
}
