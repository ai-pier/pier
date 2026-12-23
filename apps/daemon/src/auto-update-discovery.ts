import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { AutoUpdateExtensionKind } from '@ai-pier/core';
import { readEntriesIsolated } from './plugin-manifest.ts';
import { sanitizeRegistryUrl } from './plugin-packages.ts';
import {
  providerExtensionsDir,
  readProviderExtensionEntries,
  type ProviderExtensionConfigEntry,
} from './provider-extensions.ts';
import { readRuntimePackageMetadata } from './runtime-package-metadata.ts';
import {
  NPM_SPEC_PATTERN,
  readRuntimeEntries,
  runtimePackagesDir,
  splitNpmSpec,
} from './runtimes.ts';

export const DEFAULT_NPM_REGISTRY = 'https://registry.npmjs.org/';

export interface ExtensionProbeTarget {
  kind: AutoUpdateExtensionKind;
  id: string;
  packageName: string;
  currentVersion: string | null;
  registry: string;
  recordedRegistry?: string;
}

function parseNpmrcRegistries(content: string): {
  defaultRegistry?: string;
  scoped: Map<string, string>;
} {
  let defaultRegistry: string | undefined;
  const scoped = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const rawValue = line
      .slice(eq + 1)
      .trim()
      .replace(/^["']|["']$/g, '');
    if (!rawValue) continue;
    try {
      if (key === 'registry') {
        defaultRegistry = sanitizeRegistryUrl(rawValue);
      } else if (key.startsWith('@') && key.endsWith(':registry')) {
        const scope = key.slice(0, -':registry'.length).toLowerCase();
        scoped.set(scope, sanitizeRegistryUrl(rawValue));
      }
    } catch {
      /* ignore invalid npmrc registry entries */
    }
  }
  return { defaultRegistry, scoped };
}

export function resolvePackageRegistry(
  packageName: string,
  explicitRegistry: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
  npmrcPath?: string,
): string {
  if (explicitRegistry?.trim()) {
    return sanitizeRegistryUrl(explicitRegistry.trim());
  }
  const scope = packageName.startsWith('@')
    ? packageName.slice(0, packageName.indexOf('/')).toLowerCase()
    : undefined;
  const scopedEnvKey = scope ? `npm_config_${scope.replaceAll('-', '_')}:registry` : undefined;
  if (scopedEnvKey && env[scopedEnvKey]?.trim()) {
    try {
      return sanitizeRegistryUrl(env[scopedEnvKey]!.trim());
    } catch {
      /* fall through */
    }
  }
  const candidateNpmrc =
    npmrcPath ?? env.NPM_CONFIG_USERCONFIG?.trim() ?? join(env.HOME ?? homedir(), '.npmrc');
  if (candidateNpmrc && existsSync(candidateNpmrc)) {
    try {
      const parsed = parseNpmrcRegistries(readFileSync(candidateNpmrc, 'utf8'));
      if (scope && parsed.scoped.has(scope)) return parsed.scoped.get(scope)!;
      if (parsed.defaultRegistry) return parsed.defaultRegistry;
    } catch {
      /* fall through */
    }
  }
  if (env.npm_config_registry?.trim()) {
    try {
      return sanitizeRegistryUrl(env.npm_config_registry.trim());
    } catch {
      /* fall through */
    }
  }
  return DEFAULT_NPM_REGISTRY;
}

export async function readInstalledPackageVersionNear(
  modulePath: string,
  expectedName?: string,
): Promise<string | null> {
  let dir = dirname(modulePath);
  for (let depth = 0; depth < 6; depth++) {
    const pkgPath = join(dir, 'package.json');
    try {
      const parsed = JSON.parse(await readFile(pkgPath, 'utf8')) as {
        name?: unknown;
        version?: unknown;
      };
      if (
        typeof parsed.version === 'string' &&
        parsed.version.trim() &&
        (!expectedName || parsed.name === expectedName)
      ) {
        return parsed.version.trim();
      }
    } catch {
      /* walk upward */
    }
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

function isPathWithin(parent: string, child: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

function extractPackageFromNodeModulesPath(modulePath: string): string | undefined {
  const normalized = modulePath.replaceAll('\\', '/');
  const marker = '/node_modules/';
  const idx = normalized.lastIndexOf(marker);
  if (idx < 0) return undefined;
  const rest = normalized.slice(idx + marker.length);
  const parts = rest.split('/').filter(Boolean);
  const candidate = rest.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
  return candidate && NPM_SPEC_PATTERN.test(candidate) ? candidate : undefined;
}

/**
 * Determines whether a `provider-extensions.json` entry is a managed npm package
 * (rather than a local file or local package directory) and returns its canonical
 * npm package name when eligible for automatic registry updates.
 */
export function extractManagedProviderExtensionPackage(
  stateDir: string,
  entry: ProviderExtensionConfigEntry,
): string | undefined {
  const managedRoot = providerExtensionsDir(stateDir);
  const moduleInManagedRoot = isPathWithin(managedRoot, entry.module);
  const installDirInManagedRoot = Boolean(
    entry.installDir && isPathWithin(managedRoot, entry.installDir),
  );
  const normalizedModule = entry.module.replaceAll('\\', '/');

  if (entry.package !== undefined) {
    const rawPkg = entry.package.trim();
    if (!rawPkg || isAbsolute(rawPkg) || !NPM_SPEC_PATTERN.test(rawPkg)) return undefined;
    const { name } = splitNpmSpec(rawPkg);
    const inNodeModules = normalizedModule.includes(`/node_modules/${name}/`);
    if (!moduleInManagedRoot && !installDirInManagedRoot && !inNodeModules) {
      return undefined;
    }
    return name;
  }

  if (!moduleInManagedRoot) return undefined;
  return extractPackageFromNodeModulesPath(entry.module);
}

export async function discoverInstalledExtensions(
  stateDir: string,
  env: NodeJS.ProcessEnv,
  npmrcPath?: string,
): Promise<ExtensionProbeTarget[]> {
  const targets: ExtensionProbeTarget[] = [];
  const seenKeys = new Set<string>();

  // 1. Installed plugins from plugins.json with npm package source.
  const { entries: pluginEntries } = await readEntriesIsolated(stateDir, env);
  for (const entry of pluginEntries) {
    if (entry.enabled === false) continue;
    if (!entry.source || isAbsolute(entry.source) || !NPM_SPEC_PATTERN.test(entry.source)) {
      continue;
    }
    const { name: packageName } = splitNpmSpec(entry.source);
    let recordedRegistry: string | undefined;
    if (entry.registry) {
      try {
        recordedRegistry = sanitizeRegistryUrl(entry.registry);
      } catch {
        continue;
      }
    }
    const registry = resolvePackageRegistry(packageName, recordedRegistry, env, npmrcPath);
    const id = entry.id ?? packageName;
    const key = `plugin:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const diskVersion = await readInstalledPackageVersionNear(entry.module, packageName);
    const currentVersion = diskVersion ?? entry.details?.version ?? null;
    targets.push({
      kind: 'plugin',
      id,
      packageName,
      currentVersion,
      registry,
      ...(recordedRegistry ? { recordedRegistry } : {}),
    });
  }

  // 2. Installed runtimes backed by runtime-package-metadata and active in runtimes.json.
  const [runtimeConfig, metadata] = await Promise.all([
    readRuntimeEntries(stateDir, env).catch(() => ({ file: '', entries: [] })),
    readRuntimePackageMetadata(stateDir).catch(() => ({})),
  ]);
  const packagesRoot = runtimePackagesDir(stateDir).replaceAll('\\', '/');
  for (const record of Object.values(metadata)) {
    const packageName = record.package;
    if (!packageName || !NPM_SPEC_PATTERN.test(packageName)) continue;
    const marker = `/node_modules/${packageName}/`;
    const activeEntry = runtimeConfig.entries.find((item) => {
      const normalized = item.module.replaceAll('\\', '/');
      return (
        normalized.includes(marker) ||
        normalized.startsWith(`${packagesRoot}/node_modules/${packageName}/`)
      );
    });
    if (!activeEntry) continue;

    let recordedRegistry: string | undefined;
    if (record.registry) {
      try {
        recordedRegistry = sanitizeRegistryUrl(record.registry);
      } catch {
        continue;
      }
    }
    const registry = resolvePackageRegistry(packageName, recordedRegistry, env, npmrcPath);
    const key = `runtime:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const pkgDir = join(runtimePackagesDir(stateDir), 'node_modules', ...packageName.split('/'));
    const diskVersion = await readInstalledPackageVersionNear(
      join(pkgDir, 'index.js'),
      packageName,
    );
    targets.push({
      kind: 'runtime',
      id: packageName,
      packageName,
      currentVersion: diskVersion,
      registry,
      ...(recordedRegistry ? { recordedRegistry } : {}),
    });
  }

  // 3. Fallback discovery for legacy CLI-installed runtimes under runtime-packages/node_modules/
  //    that predate metadata.json recording.
  const runtimeNodeModulesPrefix = `${packagesRoot}/node_modules/`;
  for (const entry of runtimeConfig.entries) {
    const normalized = entry.module.replaceAll('\\', '/');
    const idx = normalized.indexOf(runtimeNodeModulesPrefix);
    if (idx < 0) continue;
    const rest = normalized.slice(idx + runtimeNodeModulesPrefix.length);
    const parts = rest.split('/').filter(Boolean);
    const packageName = rest.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
    if (!packageName || !NPM_SPEC_PATTERN.test(packageName)) continue;
    const key = `runtime:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const registry = resolvePackageRegistry(packageName, undefined, env, npmrcPath);
    const pkgDir = join(runtimePackagesDir(stateDir), 'node_modules', ...packageName.split('/'));
    const diskVersion = await readInstalledPackageVersionNear(
      join(pkgDir, 'index.js'),
      packageName,
    );
    targets.push({
      kind: 'runtime',
      id: packageName,
      packageName,
      currentVersion: diskVersion,
      registry,
    });
  }

  // 4. Installed npm provider extensions from provider-extensions.json (skipping local paths).
  const providerConfig = await readProviderExtensionEntries(stateDir, env).catch(() => ({
    file: '',
    entries: [] as ProviderExtensionConfigEntry[],
  }));
  for (const entry of providerConfig.entries) {
    const packageName = extractManagedProviderExtensionPackage(stateDir, entry);
    if (!packageName) continue;

    let recordedRegistry: string | undefined;
    if (entry.registry) {
      try {
        recordedRegistry = sanitizeRegistryUrl(entry.registry);
      } catch {
        continue;
      }
    }
    const registry = resolvePackageRegistry(packageName, recordedRegistry, env, npmrcPath);
    const id = entry.id ?? packageName;
    const key = `provider-extension:${packageName}`;
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);

    const diskVersion = await readInstalledPackageVersionNear(entry.module, packageName);
    const currentVersion = diskVersion ?? entry.version?.trim() ?? null;
    targets.push({
      kind: 'provider-extension',
      id,
      packageName,
      currentVersion,
      registry,
      ...(recordedRegistry ? { recordedRegistry } : {}),
    });
  }

  return targets;
}
