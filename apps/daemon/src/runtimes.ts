import {
  formatNpmInstallError,
  resolveNpmInstallTimeoutMs,
  runNpm,
  sanitizeRegistryUrl,
  type NpmRunner,
} from './npm-command.ts';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { access, chmod, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  agentIdPattern,
  PierError,
  trustDomains,
  type SessionMcpProvider,
  type SessionProviderResolver,
  type TrustDomain,
} from '@ai-pier/core';
import {
  runtimeProtocolVersion,
  type RuntimeContext,
  type RuntimeExtension,
} from '@ai-pier/core/runtime';
import type { Binding } from '@ai-pier/core/service';
import { z } from 'zod';
import {
  readRuntimePackageMetadata,
  upsertRuntimePackage,
  type RuntimePackageMetadata,
} from './runtime-package-metadata.ts';

const PUBLIC_NPM_REGISTRY = 'https://registry.npmjs.org/';
export const NPM_SPEC_PATTERN =
  /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9._^~+-]+)?$/;

export interface BuiltinRuntimePreset {
  readonly package: string;
  readonly defaultId: string;
  readonly defaultOptions: Readonly<Record<string, unknown>>;
}

export const builtinRuntimePresets: Readonly<Record<string, BuiltinRuntimePreset>> = {
  gemini: {
    package: '@ai-pier/runtime-acp',
    defaultId: 'acp-gemini',
    defaultOptions: Object.freeze({ preset: 'gemini' }),
  },
  opencode: {
    package: '@ai-pier/runtime-acp',
    defaultId: 'acp-opencode',
    defaultOptions: Object.freeze({ preset: 'opencode' }),
  },
};

import { builtinRuntimeAliases } from './runtime-aliases.ts';
export { builtinRuntimeAliases };

export interface RuntimeConfigEntry {
  module: string;
  options?: Record<string, unknown>;
}

export interface ResolvedRuntimeEntry extends RuntimeConfigEntry {
  extension: RuntimeExtension;
  identity: { id: string; label: string; trustDomain?: TrustDomain };
}

export interface RuntimeEntrySummary extends RuntimeConfigEntry {
  id?: string;
  label?: string;
  exists: boolean;
  error?: string;
}

export interface AddRuntimeResult {
  target: string;
  id: string;
  label: string;
  module: string;
  installedFrom?: string;
  packageName?: string;
  updated: boolean;
}

export const configSchema = z
  .array(
    z.strictObject({
      module: z.string().refine(isAbsolute, 'Extension module paths must be absolute'),
      options: z.record(z.string(), z.unknown()).optional(),
    }),
  )
  .max(64);

export function runtimesFile(stateDir: string, env: NodeJS.ProcessEnv = process.env): string {
  const file = env.PIER_RUNTIME_CONFIG ?? join(stateDir, 'runtimes.json');
  if (!isAbsolute(file)) throw new Error('PIER_RUNTIME_CONFIG must be an absolute path');
  return file;
}

export function runtimePackagesDir(stateDir: string): string {
  return join(stateDir, 'runtime-packages');
}

export async function readRuntimeEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: RuntimeConfigEntry[] }> {
  const file = runtimesFile(stateDir, env);
  const raw = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return '[]';
    throw error;
  });
  return { file, entries: configSchema.parse(JSON.parse(raw)) };
}

async function writeRuntimeEntries(file: string, entries: readonly RuntimeConfigEntry[]) {
  const dir = dirname(file);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') await chmod(dir, 0o700);
  const temp = file + '.' + randomBytes(6).toString('hex') + '.tmp';
  await writeFile(temp, JSON.stringify(entries, null, 2) + '\n', { mode: 0o600 });
  if (process.platform !== 'win32') await chmod(temp, 0o600);
  await rename(temp, file);
}

export async function importRuntimeExtension(
  modulePath: string,
  cacheBust?: string,
): Promise<RuntimeExtension> {
  if (!isAbsolute(modulePath)) {
    throw new PierError('invalid_request', '运行时扩展模块路径必须是绝对路径。', 400);
  }
  const baseUrl = pathToFileURL(modulePath).href;
  const url = cacheBust ? `${baseUrl}?v=${encodeURIComponent(cacheBust)}` : baseUrl;
  const { default: extension } = (await import(url)) as {
    default?: RuntimeExtension;
  };
  if (
    extension?.protocolVersion !== runtimeProtocolVersion ||
    (extension.hosting !== undefined &&
      extension.hosting !== 'broker' &&
      extension.hosting !== 'in-process') ||
    typeof extension.id !== 'string' ||
    !agentIdPattern.test(extension.id) ||
    typeof extension.label !== 'string' ||
    !extension.label.trim() ||
    extension.label.length > 80 ||
    (extension.identify !== undefined && typeof extension.identify !== 'function') ||
    (extension.trustDomain !== undefined &&
      !(trustDomains as readonly string[]).includes(extension.trustDomain)) ||
    typeof extension.create !== 'function'
  ) {
    throw new PierError(
      'invalid_extension',
      'Invalid runtime extension or protocol version: ' + modulePath,
      400,
    );
  }
  return extension;
}

export function resolveRuntimeIdentity(
  extension: RuntimeExtension,
  options?: Readonly<Record<string, unknown>>,
): { id: string; label: string; trustDomain?: TrustDomain } {
  if (!extension.identify) {
    return {
      id: extension.id,
      label: extension.label,
      ...(extension.trustDomain && { trustDomain: extension.trustDomain }),
    };
  }
  let resolved: { id: string; label?: string; trustDomain?: TrustDomain };
  try {
    resolved = extension.identify(Object.freeze({ ...(options ?? {}) }));
  } catch (error) {
    if (error instanceof PierError) throw error;
    throw new PierError(
      'invalid_extension',
      `运行时扩展身份解析失败：${error instanceof Error ? error.message : String(error)}`,
      400,
    );
  }
  if (
    !resolved ||
    typeof resolved !== 'object' ||
    typeof resolved.id !== 'string' ||
    !agentIdPattern.test(resolved.id) ||
    (resolved.label !== undefined &&
      (typeof resolved.label !== 'string' ||
        !resolved.label.trim() ||
        resolved.label.length > 80)) ||
    (resolved.trustDomain !== undefined &&
      !(trustDomains as readonly string[]).includes(resolved.trustDomain))
  ) {
    throw new PierError(
      'invalid_extension',
      'Invalid runtime identity resolved from options: ' + extension.id,
      400,
    );
  }
  const trustDomain = resolved.trustDomain ?? extension.trustDomain;
  return {
    id: resolved.id,
    label: resolved.label ?? extension.label,
    ...(trustDomain && { trustDomain }),
  };
}

export function resolveRegisteredOptions(
  incoming: Record<string, unknown> | undefined,
  existing: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  const chosen = incoming !== undefined ? incoming : existing;
  return chosen && Object.keys(chosen).length > 0 ? chosen : undefined;
}

export function splitNpmSpec(spec: string): { name: string; hasVersion: boolean } {
  if (spec.startsWith('@')) {
    const slash = spec.indexOf('/');
    const at = slash > 0 ? spec.indexOf('@', slash + 1) : -1;
    return at > 0
      ? { name: spec.slice(0, at), hasVersion: true }
      : { name: spec, hasVersion: false };
  }
  const at = spec.indexOf('@');
  return at > 0 ? { name: spec.slice(0, at), hasVersion: true } : { name: spec, hasVersion: false };
}

function lookupBuiltinRuntimePreset(raw: string): BuiltinRuntimePreset | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith('@') || looksLikeLocalPath(trimmed)) return undefined;
  const at = trimmed.indexOf('@');
  const base = at > 0 ? trimmed.slice(0, at) : trimmed;
  return builtinRuntimePresets[base.toLowerCase()];
}

function expandShorthand(raw: string): string {
  const trimmed = raw.trim();
  const at = trimmed.startsWith('@') ? -1 : trimmed.indexOf('@');
  const base = at > 0 ? trimmed.slice(0, at) : trimmed;
  const versionSuffix = at > 0 ? trimmed.slice(at) : '';
  const alias = builtinRuntimeAliases[base.toLowerCase()];
  return alias ? alias + versionSuffix : trimmed;
}

function pickExportPath(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (!value || typeof value !== 'object') return undefined;
  const obj = value as Record<string, unknown>;
  for (const key of ['import', 'node', 'default']) {
    const picked = pickExportPath(obj[key]);
    if (picked) return picked;
  }
  return undefined;
}

export async function resolvePackageEntry(pkgDir: string): Promise<string> {
  const pkgJsonPath = join(pkgDir, 'package.json');
  const manifest = JSON.parse(await readFile(pkgJsonPath, 'utf8')) as {
    exports?: unknown;
    main?: string;
  };
  let rel: string | undefined;
  if (typeof manifest.exports === 'string') {
    rel = manifest.exports;
  } else if (manifest.exports && typeof manifest.exports === 'object') {
    const rootExport = (manifest.exports as Record<string, unknown>)['.'];
    rel = pickExportPath(rootExport ?? manifest.exports);
  }
  const entry = resolve(pkgDir, rel ?? manifest.main ?? 'index.js');
  await access(entry);
  return entry;
}

async function findInstalledPackageDir(stateDir: string, pkgName: string): Promise<string | null> {
  const localPkgDir = join(runtimePackagesDir(stateDir), 'node_modules', ...pkgName.split('/'));
  if (existsSync(join(localPkgDir, 'package.json'))) return localPkgDir;

  try {
    const req = createRequire(import.meta.url);
    const pkgJson = req.resolve(`${pkgName}/package.json`);
    return dirname(pkgJson);
  } catch {
    return null;
  }
}

export type { NpmRunner };

function normalizeRuntimeRegistryOption(raw: string): string {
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

async function runNpmInstall(
  installDir: string,
  spec: string,
  registry: string | undefined,
  env: NodeJS.ProcessEnv,
  npmRunner: NpmRunner = runNpm,
  installTimeoutMs?: number,
): Promise<void> {
  await mkdir(installDir, { recursive: true, mode: 0o700 });
  const pkgJsonPath = join(installDir, 'package.json');
  if (!existsSync(pkgJsonPath)) {
    await writeFile(
      pkgJsonPath,
      JSON.stringify({ name: 'pier-runtime-packages', private: true }, null, 2) + '\n',
      { mode: 0o600 },
    );
  }
  const trimmedRegistry = registry?.trim() || undefined;
  const baseArgs = ['install', '--prefix', installDir, '--no-audit', '--no-fund', '--save-exact'];
  if (trimmedRegistry) baseArgs.push('--registry', trimmedRegistry);
  baseArgs.push(spec);

  const timeout = resolveNpmInstallTimeoutMs({
    timeoutMs: installTimeoutMs,
    env,
    envKeys: ['PIER_RUNTIME_INSTALL_TIMEOUT_MS'],
  });
  try {
    await npmRunner(baseArgs, {
      env,
      maxBuffer: 10 * 1024 * 1024,
      timeout,
      killSignal: 'SIGKILL',
    });
  } catch (error) {
    const stderr = String((error as { stderr?: string })?.stderr ?? '');
    const stdout = String((error as { stdout?: string })?.stdout ?? '');
    const combined = `${stderr}\n${stdout}`;
    const isNotFound = /E404|404 Not Found/i.test(combined);
    const isOfficialPackage = spec.startsWith('@ai-pier/runtime-');
    if (!trimmedRegistry && isNotFound && isOfficialPackage) {
      const retryArgs = [
        'install',
        '--prefix',
        installDir,
        '--no-audit',
        '--no-fund',
        '--save-exact',
        '--registry',
        PUBLIC_NPM_REGISTRY,
        spec,
      ];
      try {
        await npmRunner(retryArgs, {
          env,
          maxBuffer: 10 * 1024 * 1024,
          timeout,
          killSignal: 'SIGKILL',
        });
        return;
      } catch (retryError) {
        throw new PierError(
          'runtime_install_failed',
          formatNpmInstallError({
            kind: 'runtime',
            source: spec,
            registry: PUBLIC_NPM_REGISTRY,
            timeoutMs: timeout,
            error: retryError,
          }),
          500,
        );
      }
    }
    throw new PierError(
      'runtime_install_failed',
      formatNpmInstallError({
        kind: 'runtime',
        source: spec,
        registry: trimmedRegistry,
        timeoutMs: timeout,
        error,
      }),
      500,
    );
  }
}

async function readInstallDeps(installDir: string): Promise<Record<string, string>> {
  try {
    const parsed = JSON.parse(await readFile(join(installDir, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
    };
    return parsed.dependencies ?? {};
  } catch {
    return {};
  }
}

function looksLikeLocalPath(target: string): boolean {
  return (
    isAbsolute(target) ||
    target.startsWith('./') ||
    target.startsWith('../') ||
    target.endsWith('.js') ||
    target.endsWith('.mjs') ||
    target.endsWith('.cjs') ||
    target.endsWith('.ts') ||
    target.endsWith('.tgz') ||
    target.endsWith('.tar.gz')
  );
}

async function resolveRuntimeTarget(
  stateDir: string,
  rawTarget: string,
  opts: {
    registry?: string;
    upgrade?: boolean;
    env?: NodeJS.ProcessEnv;
    npmRunner?: NpmRunner;
    installTimeoutMs?: number;
  },
): Promise<{ modulePath: string; installedFrom?: string; packageName?: string }> {
  const env = opts.env ?? process.env;
  const trimmed = rawTarget.trim();
  if (!trimmed) throw new PierError('invalid_request', '运行时扩展标识不能为空。', 400);

  if (looksLikeLocalPath(trimmed)) {
    const absPath = resolve(trimmed);
    if (!existsSync(absPath)) {
      throw new PierError('invalid_request', `找不到指定的运行时文件：${absPath}`, 400);
    }
    if (absPath.endsWith('.tgz') || absPath.endsWith('.tar.gz')) {
      const installDir = runtimePackagesDir(stateDir);
      const before = await readInstallDeps(installDir);
      await runNpmInstall(
        installDir,
        absPath,
        opts.registry,
        env,
        opts.npmRunner,
        opts.installTimeoutMs,
      );
      const after = await readInstallDeps(installDir);
      const matchedName =
        Object.keys(after).find((name) => after[name]?.includes(absPath)) ??
        Object.keys(after).find((name) => !(name in before)) ??
        Object.keys(after).find((name) => after[name] !== before[name]);
      if (!matchedName) {
        throw new PierError('runtime_install_failed', `无法识别压缩包中的包名：${absPath}`, 500);
      }
      const pkgDir = join(installDir, 'node_modules', ...matchedName.split('/'));
      return {
        modulePath: await resolvePackageEntry(pkgDir),
        installedFrom: absPath,
        packageName: matchedName,
      };
    }
    return { modulePath: absPath };
  }

  const expanded = expandShorthand(trimmed);
  if (!NPM_SPEC_PATTERN.test(expanded)) {
    throw new PierError(
      'invalid_request',
      `无法识别的运行时标识 "${rawTarget}"。可传入简称（${Object.keys(builtinRuntimeAliases).join(' / ')}）、npm 包名或本地模块路径。`,
      400,
    );
  }
  const { name, hasVersion } = splitNpmSpec(expanded);
  if (!opts.upgrade && !hasVersion) {
    const existingDir = await findInstalledPackageDir(stateDir, name);
    if (existingDir) {
      return {
        modulePath: await resolvePackageEntry(existingDir),
        installedFrom: name,
        packageName: name,
      };
    }
  }
  const installDir = runtimePackagesDir(stateDir);
  const installSpec = opts.upgrade && !hasVersion ? `${name}@latest` : expanded;
  await runNpmInstall(
    installDir,
    installSpec,
    opts.registry,
    env,
    opts.npmRunner,
    opts.installTimeoutMs,
  );
  const pkgDir = join(installDir, 'node_modules', ...name.split('/'));
  return {
    modulePath: await resolvePackageEntry(pkgDir),
    installedFrom: expanded,
    packageName: name,
  };
}

export async function listRuntimeEntries(
  stateDir: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; entries: RuntimeEntrySummary[] }> {
  const { file, entries } = await readRuntimeEntries(stateDir, env);
  const summaries: RuntimeEntrySummary[] = [];
  for (const entry of entries) {
    const exists = existsSync(entry.module);
    if (!exists) {
      summaries.push({ ...entry, exists: false, error: '模块文件不存在' });
      continue;
    }
    try {
      const ext = await importRuntimeExtension(entry.module);
      const identity = resolveRuntimeIdentity(ext, entry.options);
      summaries.push({ ...entry, id: identity.id, label: identity.label, exists: true });
    } catch (error) {
      summaries.push({
        ...entry,
        exists: true,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return { file, entries: summaries };
}

export async function addRuntimeEntries(
  stateDir: string,
  targets: readonly string[],
  opts: {
    options?: Record<string, unknown>;
    registry?: string;
    upgrade?: boolean;
    env?: NodeJS.ProcessEnv;
    npmRunner?: NpmRunner;
    installTimeoutMs?: number;
  } = {},
): Promise<{ file: string; added: AddRuntimeResult[]; restartRequired: true }> {
  if (!targets.length) {
    throw new PierError(
      'invalid_request',
      `请至少指定一个运行时，例如：pier runtime add ${Object.keys(builtinRuntimeAliases).join(' ')}`,
      400,
    );
  }
  if (targets.length > 1 && opts.options !== undefined) {
    throw new PierError(
      'invalid_request',
      '同时添加多个运行时时不能共用 --options，请单独为需要配置的运行时执行 add。',
      400,
    );
  }
  const rawRegistry = opts.registry !== undefined ? opts.registry.trim() : undefined;
  const explicitSavedRegistry =
    rawRegistry !== undefined ? normalizeRuntimeRegistryOption(rawRegistry) : undefined;
  const env = opts.env ?? process.env;
  const { file, entries } = await readRuntimeEntries(stateDir, env);

  // Map existing entries by effective runtime id so multi-instance packages deduplicate by id.
  const existingIds = new Map<number, string>();
  for (let i = 0; i < entries.length; i++) {
    if (!existsSync(entries[i].module)) continue;
    try {
      const ext = await importRuntimeExtension(entries[i].module);
      existingIds.set(i, resolveRuntimeIdentity(ext, entries[i].options).id);
    } catch {
      /* keep untouched */
    }
  }

  const added: AddRuntimeResult[] = [];
  for (const target of targets) {
    const preset = lookupBuiltinRuntimePreset(target);
    if (
      preset &&
      opts.options !== undefined &&
      opts.options.preset !== undefined &&
      opts.options.preset !== preset.defaultOptions.preset
    ) {
      throw new PierError(
        'invalid_request',
        `运行时简称 "${target}" 已固定 preset="${String(preset.defaultOptions.preset)}"，如需其他预设请直接使用 "acp" 并传入 --options。`,
        400,
      );
    }
    const { modulePath, installedFrom, packageName } = await resolveRuntimeTarget(
      stateDir,
      target,
      opts,
    );
    const normalizedModule = resolve(modulePath);
    const ext = await importRuntimeExtension(normalizedModule);
    const pkgSegment = packageName ? `/node_modules/${packageName}/` : undefined;
    for (let idx = 0; idx < entries.length; idx++) {
      if (existingIds.has(idx)) continue;
      const item = entries[idx];
      const matchesTargetPackage =
        resolve(item.module) === normalizedModule ||
        (pkgSegment !== undefined && item.module.replaceAll('\\', '/').includes(pkgSegment));
      if (!matchesTargetPackage) continue;
      try {
        existingIds.set(idx, resolveRuntimeIdentity(ext, item.options).id);
      } catch {
        /* keep untouched */
      }
    }
    const incomingOptions =
      opts.options !== undefined
        ? preset
          ? { ...preset.defaultOptions, ...opts.options }
          : opts.options
        : undefined;
    const lookupOptions = incomingOptions ?? (preset ? { ...preset.defaultOptions } : undefined);
    const lookupIdentity = resolveRuntimeIdentity(ext, lookupOptions);
    const existingIndex = entries.findIndex(
      (item, idx) =>
        existingIds.get(idx) === lookupIdentity.id ||
        (!ext.identify &&
          (resolve(item.module) === normalizedModule ||
            (pkgSegment !== undefined &&
              (!existingIds.has(idx) || existingIds.get(idx) === lookupIdentity.id) &&
              item.module.replaceAll('\\', '/').includes(pkgSegment)))),
    );
    const prevEntry = existingIndex >= 0 ? entries[existingIndex] : undefined;
    const effectiveOptions = resolveRegisteredOptions(
      incomingOptions,
      prevEntry?.options ?? (preset ? { ...preset.defaultOptions } : undefined),
    );
    const identity =
      existingIndex >= 0 && incomingOptions === undefined
        ? resolveRuntimeIdentity(ext, effectiveOptions)
        : lookupIdentity;
    const entry: RuntimeConfigEntry = {
      module: normalizedModule,
      ...(effectiveOptions !== undefined && { options: effectiveOptions }),
    };
    if (existingIndex >= 0) {
      entries[existingIndex] = entry;
      existingIds.set(existingIndex, identity.id);
    } else {
      existingIds.set(entries.length, identity.id);
      entries.push(entry);
    }
    added.push({
      target,
      id: identity.id,
      label: identity.label,
      module: normalizedModule,
      ...(installedFrom && { installedFrom }),
      ...(packageName && { packageName }),
      updated: existingIndex >= 0,
    });
  }

  await writeRuntimeEntries(file, entries);
  const existingMeta: RuntimePackageMetadata = await readRuntimePackageMetadata(stateDir).catch(
    (): RuntimePackageMetadata => ({}),
  );
  for (const item of added) {
    if (!item.packageName) continue;
    if (item.installedFrom && looksLikeLocalPath(item.installedFrom)) continue;
    const effectiveRegistry = explicitSavedRegistry ?? existingMeta[item.packageName]?.registry;
    await upsertRuntimePackage(stateDir, item.packageName, effectiveRegistry);
  }
  return { file, added, restartRequired: true };
}

export async function removeRuntimeEntry(
  stateDir: string,
  target: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ file: string; removed: string; remaining: number; restartRequired: true }> {
  const { file, entries } = await listRuntimeEntries(stateDir, env);
  const trimmed = target.trim();
  const expanded = expandShorthand(trimmed);
  const { name: pkgName } = splitNpmSpec(expanded);
  const pkgSegment = `/node_modules/${pkgName}/`;
  const normalizedPath = isAbsolute(trimmed) || looksLikeLocalPath(trimmed) ? resolve(trimmed) : '';

  const preset = lookupBuiltinRuntimePreset(trimmed);
  const exactIdMatch = entries.some((item) => item.id === trimmed);
  const presetIdMatch = !exactIdMatch && preset ? preset.defaultId : undefined;
  const kept: RuntimeConfigEntry[] = [];
  let removedCount = 0;
  for (const item of entries) {
    const matches = exactIdMatch
      ? item.id === trimmed
      : presetIdMatch !== undefined
        ? item.id === presetIdMatch
        : item.id === trimmed ||
          item.module === trimmed ||
          (normalizedPath && resolve(item.module) === normalizedPath) ||
          item.module.replaceAll('\\', '/').includes(pkgSegment);
    if (matches) {
      removedCount++;
    } else {
      kept.push({
        module: item.module,
        ...(item.options && Object.keys(item.options).length > 0 && { options: item.options }),
      });
    }
  }
  if (removedCount === 0) {
    throw new PierError('runtime_not_found', `未在运行时清单中找到 "${target}"。`, 404);
  }
  await writeRuntimeEntries(file, kept);
  return { file, removed: target, remaining: kept.length, restartRequired: true };
}

export async function resolveRuntimeEntries(
  state: string,
  env: NodeJS.ProcessEnv,
  options?: { bypassModuleCache?: boolean },
): Promise<ResolvedRuntimeEntry[]> {
  const file = runtimesFile(state, env);
  const config = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (!env.PIER_RUNTIME_CONFIG && error.code === 'ENOENT') return '[]';
    throw error;
  });
  const entries = configSchema.parse(JSON.parse(config));
  const resolved: ResolvedRuntimeEntry[] = [];
  const agentIds = new Set<string>();
  for (const entry of entries) {
    let cacheBust: string | undefined;
    if (options?.bypassModuleCache) {
      const info = await stat(entry.module);
      cacheBust = `${info.mtimeMs}-${info.size}`;
    }
    const extension = await importRuntimeExtension(entry.module, cacheBust);
    const identity = resolveRuntimeIdentity(extension, entry.options);
    if (agentIds.has(identity.id)) throw new Error('Duplicate runtime extension: ' + identity.id);
    agentIds.add(identity.id);
    resolved.push({ ...entry, extension, identity });
  }
  return resolved;
}

export function splitRuntimeEntries(entries: readonly ResolvedRuntimeEntry[]) {
  return {
    broker: entries.filter(({ extension }) => extension.hosting === 'broker'),
    inProcess: entries.filter(({ extension }) => extension.hosting !== 'broker'),
  };
}

export async function loadRuntimeBindings(
  entries: readonly ResolvedRuntimeEntry[],
  state: string,
  env: NodeJS.ProcessEnv,
  sessionMcp: (identity: string) => SessionMcpProvider,
  sessionProviders?: (identity: string) => SessionProviderResolver,
  quotaScope?: RuntimeContext['quotaScope'],
  peekQuotaScope?: RuntimeContext['peekQuotaScope'],
): Promise<Binding[]> {
  const bindings: Binding[] = [];
  try {
    for (const { identity, extension, options } of entries) {
      const runtimeStateDir = join(state, 'runtimes', identity.id);
      await mkdir(runtimeStateDir, { recursive: true, mode: 0o700 });
      await chmod(runtimeStateDir, 0o700).catch(() => {});
      const binding = await extension.create({
        env: Object.freeze({ ...env }),
        stateDir: runtimeStateDir,
        options: Object.freeze(options ?? {}),
        sessionMcp: (source) => sessionMcp(identity.id + ':' + source),
        ...(quotaScope && {
          quotaScope: (source: string, accountIdentity?: string) =>
            quotaScope(identity.id + ':' + source, accountIdentity),
        }),
        ...(peekQuotaScope && {
          peekQuotaScope: (source: string, accountIdentity?: string) =>
            peekQuotaScope(identity.id + ':' + source, accountIdentity),
        }),
        ...(sessionProviders && {
          providers: (source) => sessionProviders(identity.id + ':' + source),
        }),
      });
      const trustDomain =
        binding.trustDomain ??
        binding.adapter?.trustDomain ??
        identity.trustDomain ??
        extension.trustDomain;
      bindings.push({
        ...binding,
        label: identity.label,
        ...(trustDomain && { trustDomain }),
      });
      if (
        !binding.source ||
        binding.adapter?.agent !== identity.id ||
        ['list', 'lookup', 'read', 'send'].some(
          (name) => typeof binding.adapter[name as keyof typeof binding.adapter] !== 'function',
        )
      )
        throw new Error('Runtime adapter does not match its registration: ' + identity.id);
    }
    return bindings;
  } catch (error) {
    await Promise.allSettled(bindings.map(async ({ adapter }) => adapter?.close?.()));
    throw error;
  }
}

export {
  loadRuntimeBindingsResilient,
  loadRuntimesResilient,
  resolveRuntimeEntriesResilient,
  runtimeFailuresToIssues,
  formatRuntimeRemediationHint,
  syntheticRuntimeAgent,
} from './runtime-load.ts';
export type {
  RuntimeLoadFailure,
  RuntimeLoadStage,
  ResilientRuntimeLoad,
  ResilientRuntimeResolution,
} from './runtime-load.ts';

export async function loadRuntimes(
  state: string,
  env: NodeJS.ProcessEnv,
  sessionMcp: (identity: string) => SessionMcpProvider,
  sessionProviders?: (identity: string) => SessionProviderResolver,
  quotaScope?: RuntimeContext['quotaScope'],
  peekQuotaScope?: RuntimeContext['peekQuotaScope'],
): Promise<Binding[]> {
  const { inProcess } = splitRuntimeEntries(await resolveRuntimeEntries(state, env));
  return loadRuntimeBindings(
    inProcess,
    state,
    env,
    sessionMcp,
    sessionProviders,
    quotaScope,
    peekQuotaScope,
  );
}
