import { existsSync } from 'node:fs';
import { rm, stat } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
import { PierError } from '@ai-pier/core';
import { sanitizeRegistryUrl, type NpmRunner } from './npm-command.ts';
import {
  cleanupUnusedProviderExtensionInstallDirs,
  installManagedProviderExtension,
  isTarballPath,
  looksLikeLocalPath,
  normalizeRegistryOption,
  resolveManagedDirForEntry,
  type InstalledProviderTarget,
} from './provider-extension-install.ts';
import {
  importProviderExtension,
  providerExtensionsDir,
  readPackageMetadata,
  readProviderExtensionEntries,
  writeProviderExtensionEntries,
  type ProviderExtensionConfigEntry,
} from './provider-extensions.ts';
import {
  NPM_SPEC_PATTERN,
  resolvePackageEntry,
  resolveRegisteredOptions,
  splitNpmSpec,
} from './runtimes.ts';

export { cleanupUnusedProviderExtensionInstallDirs };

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
  installTimeoutMs?: number;
  npmRunner?: NpmRunner;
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
      summaries.push({ ...baseEntry, exists: false, managed, error: '模块文件不存在' });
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

  const existingIds = new Map<number, string>();
  for (let i = 0; i < entries.length; i++) {
    if (entries[i].id) {
      existingIds.set(i, entries[i].id!);
      continue;
    }
    if (!existsSync(entries[i].module)) continue;
    try {
      existingIds.set(i, (await importProviderExtension(entries[i].module)).id);
    } catch {
      /* keep legacy broken entry untouched */
    }
  }

  const createdInstallDirs: string[] = [];
  const added: AddProviderExtensionItem[] = [];

  try {
    for (const rawTarget of targets) {
      const trimmed = rawTarget.trim();
      if (!trimmed) throw new PierError('invalid_request', '代理网关扩展标识不能为空。', 400);

      const localExists = existsSync(trimmed);
      if (!localExists && looksLikeLocalPath(trimmed)) {
        throw new PierError(
          'invalid_request',
          `找不到指定的代理网关扩展文件：${resolve(trimmed)}`,
          400,
        );
      }

      const absLocalPath = localExists ? resolve(trimmed) : undefined;
      const isLocalTarball = Boolean(absLocalPath && isTarballPath(absLocalPath));
      const targetPkgSpec =
        !localExists && NPM_SPEC_PATTERN.test(trimmed) ? splitNpmSpec(trimmed) : undefined;

      const matchedIndex = entries.findIndex((item, idx) => {
        if (absLocalPath && !isLocalTarball) return resolve(item.module) === absLocalPath;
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
          ...(opts.installTimeoutMs !== undefined && { installTimeoutMs: opts.installTimeoutMs }),
          ...(opts.npmRunner && { npmRunner: opts.npmRunner }),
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
            ...(opts.installTimeoutMs !== undefined && { installTimeoutMs: opts.installTimeoutMs }),
            ...(opts.npmRunner && { npmRunner: opts.npmRunner }),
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
        effectiveSavedRegistry ??
        (!localExists && prevEntry?.registry
          ? normalizeRegistryOption(prevEntry.registry)
          : undefined);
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
