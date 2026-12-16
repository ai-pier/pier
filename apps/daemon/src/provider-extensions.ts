import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { PierError, providerIdPattern } from '@ai-pier/core';
import { providerExtensionVersion, type ProviderExtension } from '@ai-pier/core/runtime';
import { z } from 'zod';
import { redactSecrets, sanitizeRegistryUrl } from './plugins.ts';
import type { ProviderStore } from './provider-store.ts';
import {
  NPM_SPEC_PATTERN,
  resolvePackageEntry,
  resolveRegisteredOptions,
  splitNpmSpec,
} from './runtimes.ts';

const execFileAsync = promisify(execFile);
const defaultInstallTimeoutMs = 120_000;

export interface ProviderExtensionConfigEntry {
  module: string;
  options?: Record<string, unknown>;
  id?: string;
  label?: string;
  package?: string;
  version?: string;
  registry?: string;
  installDir?: string;
}

export interface ProviderExtensionEntrySummary extends ProviderExtensionConfigEntry {
  exists: boolean;
  managed: boolean;
  error?: string;
}

export interface AddProviderExtensionItem {
  target: string;
  id: string;
  label?: string;
  package?: string;
  version?: string;
  registry?: string;
  installDir?: string;
  module: string;
  updated: boolean;
}

export interface AddProviderExtensionOptions {
  options?: Record<string, unknown>;
  registry?: string;
  upgrade?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface AddProviderExtensionsResult {
  file: string;
  added: AddProviderExtensionItem[];
  restartRequired: true;
  cleanedInstallDirs?: string[];
  /** Backward-compatible top-level fields when adding a single extension. */
  extensionId?: string;
  label?: string;
  module?: string;
  updated?: boolean;
}

export interface RemoveProviderExtensionResult {
  file: string;
  removed: string;
  id?: string;
  package?: string;
  remaining: number;
  restartRequired: true;
  cleanedInstallDirs?: string[];
}

const registryUrlSchema = z.string().refine((value) => {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}, 'Registry must be an http(s) URL');

const configSchema = z
  .array(
    z.strictObject({
      module: z.string().refine(isAbsolute, 'Provider extension module paths must be absolute'),
      options: z.record(z.string(), z.unknown()).optional(),
      id: z.string().regex(providerIdPattern).optional(),
      label: z.string().min(1).max(256).optional(),
      package: z.string().min(1).max(214).optional(),
      version: z.string().min(1).max(128).optional(),
      registry: registryUrlSchema.optional(),
      installDir: z
        .string()
        .refine(isAbsolute, 'Provider extension installDir must be absolute')
        .optional(),
    }),
  )
  .max(64);

export function providerExtensionsFile(stateDir: string, env: NodeJS.ProcessEnv = process.env) {
  const file = env.PIER_PROVIDER_EXTENSIONS ?? join(stateDir, 'provider-extensions.json');
  if (!isAbsolute(file)) throw new Error('PIER_PROVIDER_EXTENSIONS must be an absolute path');
  return file;
}

export function providerExtensionsDir(stateDir: string): string {
  return join(stateDir, 'provider-extensions');
}

function normalizeRegistryOption(raw: string): string {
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

function resolveInstallTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw =
    env.PIER_PROVIDER_EXTENSION_INSTALL_TIMEOUT_MS?.trim() ||
    env.PIER_PLUGIN_INSTALL_TIMEOUT_MS?.trim();
  if (!raw) return defaultInstallTimeoutMs;
  const parsed = Number(raw);
  if (Number.isInteger(parsed) && parsed >= 100 && parsed <= 600_000) return parsed;
  return defaultInstallTimeoutMs;
}

function looksLikeLocalPath(target: string): boolean {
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

function isTarballPath(target: string): boolean {
  return /\.(?:tgz|tar\.gz)$/i.test(target);
}

function isPathWithin(parent: string, child: string): boolean {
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

function resolveManagedDirForEntry(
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
  let safeRegistry: string | undefined;
  if (registry) {
    try {
      safeRegistry = sanitizeRegistryUrl(registry);
    } catch {
      safeRegistry = redactSecrets(registry);
    }
  }
  const regSuffix = safeRegistry ? ` (${safeRegistry})` : '';

  if (
    /\bE401\b|\bE403\b|401 Unauthorized|403 Forbidden|Unable to authenticate|\bENEEDAUTH\b|need auth/i.test(
      combined,
    )
  ) {
    return (
      `Provider extension install failed for ${safeSource}: registry authentication failed (401/403)${regSuffix}. ` +
      `Check npm login / .npmrc credentials.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  if (/\bE404\b|404 Not Found|is not in this registry/i.test(combined)) {
    return (
      `Provider extension install failed for ${safeSource}: package not found (404)${regSuffix}. ` +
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
      `Provider extension install failed for ${safeSource}: network timeout or registry unreachable${regSuffix}. ` +
      `Check network connectivity and proxy settings.` +
      (summary ? ` Details: ${summary}` : '')
    );
  }
  return (
    `Provider extension install failed for ${safeSource}${regSuffix}. Check package, registry and ProviderExtension v1 export.` +
    (summary ? ` Details: ${summary}` : '')
  );
}

async function readPackageMetadata(pkgDir: string): Promise<{ name?: string; version?: string }> {
  try {
    const raw = JSON.parse(await readFile(join(pkgDir, 'package.json'), 'utf8')) as {
      name?: unknown;
      version?: unknown;
    };
    const name =
      typeof raw.name === 'string' && raw.name.trim().length > 0 && raw.name.trim().length <= 214
        ? raw.name.trim()
        : undefined;
    const version =
      typeof raw.version === 'string' &&
      raw.version.trim().length > 0 &&
      raw.version.trim().length <= 128
        ? raw.version.trim()
        : undefined;
    return { ...(name && { name }), ...(version && { version }) };
  } catch {
    return {};
  }
}

export async function readProviderExtensionEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: ProviderExtensionConfigEntry[] }> {
  const file = providerExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  return { file, entries: configSchema.parse(JSON.parse(raw)) };
}

async function writeProviderExtensionEntries(
  file: string,
  entries: readonly ProviderExtensionConfigEntry[],
) {
  configSchema.parse(entries);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  await chmod(temp, 0o600);
  await rename(temp, file);
}

export async function importProviderExtension(modulePath: string): Promise<ProviderExtension> {
  if (!isAbsolute(modulePath))
    throw new PierError('invalid_request', '扩展模块路径必须是绝对路径。', 400);
  const imported = (await import(pathToFileURL(modulePath).href)) as {
    default?: ProviderExtension | { default?: ProviderExtension; protocolVersion?: unknown };
  };
  const candidate =
    imported.default &&
    typeof imported.default === 'object' &&
    imported.default.protocolVersion === undefined &&
    'default' in imported.default
      ? imported.default.default
      : (imported.default as ProviderExtension | undefined);
  if (
    candidate?.protocolVersion !== providerExtensionVersion ||
    typeof candidate.id !== 'string' ||
    !providerIdPattern.test(candidate.id) ||
    (candidate.label !== undefined && typeof candidate.label !== 'string') ||
    typeof candidate.create !== 'function'
  ) {
    throw new PierError(
      'invalid_extension',
      '无效的代理网关扩展模块或协议版本：' + modulePath,
      400,
    );
  }
  return candidate;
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

interface InstalledProviderTarget {
  modulePath: string;
  extension: ProviderExtension;
  packageName?: string;
  version?: string;
  installDir?: string;
}

async function installManagedProviderExtension(
  stateDir: string,
  installSpec: string,
  opts: { registry?: string; env: NodeJS.ProcessEnv },
): Promise<InstalledProviderTarget> {
  const root = providerExtensionsDir(stateDir);
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700).catch(() => {});
  const dir = await mkdtemp(join(root, 'install-'));
  await chmod(dir, 0o700).catch(() => {});
  try {
    await writeFile(join(dir, 'package.json'), '{"private":true}\n', { mode: 0o600 });
    try {
      await execFileAsync(
        process.platform === 'win32' ? 'npm.cmd' : 'npm',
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
          timeout: resolveInstallTimeoutMs(opts.env),
        },
      );
    } catch (npmError) {
      throw new PierError(
        'extension_install_failed',
        formatNpmInstallError(installSpec, opts.registry, npmError),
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

export async function listProviderExtensionEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: ProviderExtensionEntrySummary[] }> {
  const { file, entries } = await readProviderExtensionEntries(stateDir, env);
  const managedRoot = providerExtensionsDir(stateDir);
  const summaries: ProviderExtensionEntrySummary[] = [];
  for (const entry of entries) {
    const managed = Boolean(resolveManagedDirForEntry(managedRoot, entry));
    const safeRegistry = entry.registry ? sanitizeRegistryUrl(entry.registry) : undefined;
    const baseEntry: ProviderExtensionConfigEntry = {
      ...entry,
      ...(safeRegistry !== undefined && { registry: safeRegistry }),
    };
    const exists = existsSync(entry.module);
    if (!exists) {
      summaries.push({
        ...baseEntry,
        exists: false,
        managed,
        error: '模块文件不存在',
      });
      continue;
    }
    try {
      const ext = await importProviderExtension(entry.module);
      const resolvedLabel = ext.label?.trim().slice(0, 256) || entry.label;
      summaries.push({
        ...baseEntry,
        id: ext.id,
        ...(resolvedLabel && { label: resolvedLabel }),
        exists: true,
        managed,
      });
    } catch (error) {
      summaries.push({
        ...baseEntry,
        exists: true,
        managed,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { file, entries: summaries };
}

export async function addProviderExtensionEntries(
  stateDir: string,
  targets: readonly string[],
  opts: AddProviderExtensionOptions = {},
): Promise<AddProviderExtensionsResult> {
  if (!targets.length) {
    throw new PierError(
      'invalid_request',
      '请至少指定一个代理网关扩展（npm 包名、.tgz 或本地模块路径）。',
      400,
    );
  }
  if (targets.length > 1 && opts.options !== undefined) {
    throw new PierError(
      'invalid_request',
      '同时添加多个代理网关扩展时不能共用 --options，请单独为需要配置的扩展执行 add。',
      400,
    );
  }

  const rawRegistry = opts.registry !== undefined ? opts.registry.trim() : undefined;
  const explicitSavedRegistry =
    rawRegistry !== undefined ? normalizeRegistryOption(rawRegistry) : undefined;
  const env = opts.env ?? process.env;
  const { file, entries } = await readProviderExtensionEntries(stateDir, env);

  // Resolve existing extension IDs (including legacy entries that lack persisted `id`).
  const existingIds = new Map<number, string>();
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].id) {
      existingIds.set(i, entries[i].id!);
      continue;
    }
    if (!existsSync(entries[i].module)) continue;
    try {
      const ext = await importProviderExtension(entries[i].module);
      existingIds.set(i, ext.id);
    } catch {
      /* keep legacy broken entry untouched */
    }
  }

  const createdInstallDirs: string[] = [];
  const added: AddProviderExtensionItem[] = [];

  try {
    for (const rawTarget of targets) {
      const trimmed = rawTarget.trim();
      if (!trimmed) {
        throw new PierError('invalid_request', '代理网关扩展标识不能为空。', 400);
      }

      const localExists = existsSync(trimmed);
      const localHint = looksLikeLocalPath(trimmed);
      if (!localExists && localHint) {
        throw new PierError(
          'invalid_request',
          `找不到指定的代理网关扩展文件：${resolve(trimmed)}`,
          400,
        );
      }

      const isLocalPath = localExists;
      const absLocalPath = isLocalPath ? resolve(trimmed) : undefined;
      const isLocalTarball = Boolean(absLocalPath && isTarballPath(absLocalPath));

      const targetPkgSpec =
        !isLocalPath && NPM_SPEC_PATTERN.test(trimmed) ? splitNpmSpec(trimmed) : undefined;

      const matchedIndex = entries.findIndex((item, idx) => {
        if (absLocalPath && !isLocalTarball) {
          return resolve(item.module) === absLocalPath;
        }
        if (item.id === trimmed || existingIds.get(idx) === trimmed) return true;
        if (targetPkgSpec && item.package === targetPkgSpec.name) return true;
        if (
          targetPkgSpec &&
          item.module.replaceAll('\\', '/').includes(`/node_modules/${targetPkgSpec.name}/`)
        ) {
          return true;
        }
        return false;
      });
      const matchedExisting = matchedIndex >= 0 ? entries[matchedIndex] : undefined;

      let installed: InstalledProviderTarget;
      let effectiveSavedRegistry: string | undefined;

      if (absLocalPath && !isLocalTarball) {
        const st = await stat(absLocalPath);
        let modulePath: string;
        let pkgMeta: { name?: string; version?: string } = {};
        if (st.isDirectory()) {
          try {
            modulePath = await resolvePackageEntry(absLocalPath);
          } catch {
            throw new PierError(
              'invalid_extension',
              `本地扩展目录缺少有效的入口文件（package.json exports/main）：${absLocalPath}`,
              400,
            );
          }
          pkgMeta = await readPackageMetadata(absLocalPath);
        } else {
          modulePath = absLocalPath;
        }
        const extension = await importProviderExtension(modulePath);
        installed = {
          modulePath,
          extension,
          ...(pkgMeta.name && { packageName: pkgMeta.name }),
          ...(pkgMeta.version && { version: pkgMeta.version }),
        };
        effectiveSavedRegistry = explicitSavedRegistry;
      } else if (absLocalPath && isLocalTarball) {
        installed = await installManagedProviderExtension(stateDir, absLocalPath, {
          ...(rawRegistry && { registry: rawRegistry }),
          env,
        });
        if (installed.installDir) createdInstallDirs.push(installed.installDir);
        effectiveSavedRegistry = explicitSavedRegistry;
      } else {
        const installSpec =
          matchedExisting &&
          (matchedExisting.id === trimmed || existingIds.get(matchedIndex) === trimmed) &&
          matchedExisting.package
            ? matchedExisting.package
            : trimmed;
        if (!NPM_SPEC_PATTERN.test(installSpec)) {
          throw new PierError(
            'invalid_request',
            `无效的代理网关扩展标识或不存在的本地路径：${trimmed}`,
            400,
          );
        }
        const specParts = splitNpmSpec(installSpec);
        const effectiveRegistry = rawRegistry ?? matchedExisting?.registry;
        effectiveSavedRegistry =
          explicitSavedRegistry ??
          (effectiveRegistry ? normalizeRegistryOption(effectiveRegistry) : undefined);

        const reuseExisting = Boolean(
          matchedExisting &&
          !opts.upgrade &&
          !specParts.hasVersion &&
          matchedExisting.package === specParts.name &&
          existsSync(matchedExisting.module) &&
          (!explicitSavedRegistry || explicitSavedRegistry === matchedExisting.registry),
        );

        if (reuseExisting && matchedExisting) {
          const extension = await importProviderExtension(matchedExisting.module);
          installed = {
            modulePath: resolve(matchedExisting.module),
            extension,
            packageName: matchedExisting.package,
            version: matchedExisting.version,
            installDir: matchedExisting.installDir,
          };
        } else {
          installed = await installManagedProviderExtension(stateDir, installSpec, {
            ...(effectiveRegistry && { registry: effectiveRegistry }),
            env,
          });
          if (installed.installDir) createdInstallDirs.push(installed.installDir);
        }
      }

      const replaceIndex = entries.findIndex(
        (item, idx) =>
          resolve(item.module) === resolve(installed.modulePath) ||
          item.id === installed.extension.id ||
          existingIds.get(idx) === installed.extension.id ||
          (installed.packageName !== undefined && item.package === installed.packageName) ||
          (matchedExisting !== undefined &&
            item === matchedExisting &&
            (!item.id || item.id === installed.extension.id)),
      );
      const prevEntry = replaceIndex >= 0 ? entries[replaceIndex] : undefined;
      const effectiveOptions = resolveRegisteredOptions(opts.options, prevEntry?.options);
      const entryRegistry =
        effectiveSavedRegistry ?? (!isLocalPath ? prevEntry?.registry : undefined);
      const trimmedLabel = installed.extension.label?.trim().slice(0, 256);

      const entry: ProviderExtensionConfigEntry = {
        module: resolve(installed.modulePath),
        ...(effectiveOptions && { options: effectiveOptions }),
        id: installed.extension.id,
        ...(trimmedLabel && { label: trimmedLabel }),
        ...(installed.packageName && { package: installed.packageName }),
        ...(installed.version && { version: installed.version }),
        ...(entryRegistry && { registry: entryRegistry }),
        ...(installed.installDir && { installDir: installed.installDir }),
      };

      if (replaceIndex >= 0) {
        entries[replaceIndex] = entry;
        existingIds.set(replaceIndex, installed.extension.id);
      } else {
        existingIds.set(entries.length, installed.extension.id);
        entries.push(entry);
      }

      added.push({
        target: rawTarget,
        id: installed.extension.id,
        ...(trimmedLabel && { label: trimmedLabel }),
        ...(installed.packageName && { package: installed.packageName }),
        ...(installed.version && { version: installed.version }),
        ...(entryRegistry && { registry: entryRegistry }),
        ...(installed.installDir && { installDir: installed.installDir }),
        module: entry.module,
        updated: replaceIndex >= 0,
      });
    }

    await writeProviderExtensionEntries(file, entries);
  } catch (error) {
    for (const dir of createdInstallDirs) {
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    }
    throw error;
  }

  const cleanedInstallDirs = await cleanupUnusedProviderExtensionInstallDirs(stateDir, entries);
  return {
    file,
    added,
    restartRequired: true,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
    ...(added.length === 1 && {
      extensionId: added[0].id,
      ...(added[0].label !== undefined && { label: added[0].label }),
      module: added[0].module,
      updated: added[0].updated,
    }),
  };
}

export async function addProviderExtensionEntry(
  stateDir: string,
  modulePath: string,
  options?: Record<string, unknown>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const result = await addProviderExtensionEntries(stateDir, [modulePath], {
    ...(options !== undefined && { options }),
    env,
  });
  const first = result.added[0];
  return {
    file: result.file,
    extensionId: first.id,
    ...(first.label !== undefined && { label: first.label }),
    ...(first.package !== undefined && { package: first.package }),
    ...(first.version !== undefined && { version: first.version }),
    ...(first.registry !== undefined && { registry: first.registry }),
    ...(first.installDir !== undefined && { installDir: first.installDir }),
    module: first.module,
    updated: first.updated,
    restartRequired: true as const,
  };
}

export async function removeProviderExtensionEntry(
  stateDir: string,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<RemoveProviderExtensionResult> {
  const trimmed = target.trim();
  if (!trimmed) {
    throw new PierError('invalid_request', '请指定要移除的代理网关扩展 ID、包名或模块路径。', 400);
  }

  const { file, entries } = await readProviderExtensionEntries(stateDir, env);
  const managedRoot = providerExtensionsDir(stateDir);
  const targetPkgName = NPM_SPEC_PATTERN.test(trimmed) ? splitNpmSpec(trimmed).name : undefined;
  const pkgSegment = targetPkgName ? `/node_modules/${targetPkgName}/` : undefined;
  const normalizedPath =
    isAbsolute(trimmed) || looksLikeLocalPath(trimmed) || existsSync(trimmed)
      ? resolve(trimmed)
      : undefined;

  let resolvedDirEntry: string | undefined;
  if (normalizedPath && existsSync(normalizedPath)) {
    try {
      if ((await stat(normalizedPath)).isDirectory()) {
        resolvedDirEntry = resolve(await resolvePackageEntry(normalizedPath));
      }
    } catch {
      /* ignore non-package directory */
    }
  }

  const kept: ProviderExtensionConfigEntry[] = [];
  const removedEntries: ProviderExtensionConfigEntry[] = [];
  const removedIds: string[] = [];

  for (const item of entries) {
    let itemId = item.id;
    if (!itemId && existsSync(item.module)) {
      try {
        itemId = (await importProviderExtension(item.module)).id;
      } catch {
        /* match by other fields */
      }
    }

    const normalizedModule = resolve(item.module);
    const matches =
      itemId === trimmed ||
      item.package === trimmed ||
      (targetPkgName !== undefined && item.package === targetPkgName) ||
      item.module === trimmed ||
      (normalizedPath !== undefined && normalizedModule === normalizedPath) ||
      (resolvedDirEntry !== undefined && normalizedModule === resolvedDirEntry) ||
      (normalizedPath !== undefined &&
        item.installDir !== undefined &&
        resolve(item.installDir) === normalizedPath) ||
      (pkgSegment !== undefined && item.module.replaceAll('\\', '/').includes(pkgSegment));

    if (matches) {
      removedEntries.push(item);
      if (itemId) removedIds.push(itemId);
    } else {
      kept.push(item);
    }
  }

  if (removedEntries.length === 0) {
    throw new PierError('extension_not_found', `未在代理网关扩展清单中找到 "${target}"。`, 404);
  }

  await writeProviderExtensionEntries(file, kept);

  const removedManagedDirs = removedEntries
    .map((entry) => resolveManagedDirForEntry(managedRoot, entry))
    .filter((dir): dir is string => Boolean(dir));
  const cleanedInstallDirs = await cleanupUnusedProviderExtensionInstallDirs(
    stateDir,
    kept,
    removedManagedDirs,
  );
  const removedPackages = removedEntries
    .map((entry) => entry.package)
    .filter((pkg): pkg is string => Boolean(pkg));

  return {
    file,
    removed: target,
    ...(removedIds.length === 1 && { id: removedIds[0] }),
    ...(removedPackages.length === 1 && { package: removedPackages[0] }),
    remaining: kept.length,
    restartRequired: true,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
  };
}

/**
 * Loads explicitly configured gateway/provider extensions from
 * `PIER_PROVIDER_EXTENSIONS` or `<stateDir>/provider-extensions.json`.
 * Mirrors `runtimes.json` so internal or third-party gateways stay cleanly isolated from core.
 */
export async function loadProviderExtensions(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  store: ProviderStore,
): Promise<string[]> {
  const file = providerExtensionsFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (!env.PIER_PROVIDER_EXTENSIONS && error.code === 'ENOENT') return '[]';
    throw error;
  });
  const entries = configSchema.parse(JSON.parse(raw));
  const loaded: string[] = [];
  const seen = new Set<string>();
  try {
    for (const entry of entries) {
      const extension = await importProviderExtension(entry.module);
      if (seen.has(extension.id)) {
        throw new Error('Duplicate provider extension: ' + extension.id);
      }
      const contribution = await extension.create({
        env: Object.freeze({ ...env }),
        stateDir,
        options: Object.freeze(entry.options ?? {}),
      });
      store.registerExtension(extension.id, contribution);
      seen.add(extension.id);
      loaded.push(extension.id);
    }
    return loaded;
  } catch (error) {
    await store.close();
    throw error;
  }
}
