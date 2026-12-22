import { isAbsolute } from 'node:path';
import type { PendingExtensionUpdate } from './auto-update-config.ts';
import { readEntries } from './plugin-manifest.ts';
import { sanitizeRegistryUrl } from './plugin-packages.ts';
import { addPluginEntries } from './plugins.ts';
import { readRuntimePackageMetadata, upsertRuntimePackage } from './runtime-package-metadata.ts';
import {
  addRuntimeEntries,
  readRuntimeEntries,
  runtimePackagesDir,
  splitNpmSpec,
  type NpmRunner,
} from './runtimes.ts';

export interface UpgradeExtensionResult {
  kind: 'plugin' | 'runtime';
  id: string;
  packageName: string;
  targetVersion: string;
  registry?: string;
  preservedOptions: boolean;
  upgraded: boolean;
}

export interface UpgradeExtensionsDeps {
  env?: NodeJS.ProcessEnv;
  addPlugins?: typeof addPluginEntries;
  addRuntimes?: typeof addRuntimeEntries;
  upsertRuntimeMeta?: typeof upsertRuntimePackage;
  npmRunner?: NpmRunner;
}

/**
 * Upgrades pending plugins and runtimes while preserving each extension's
 * recorded `registry` and `--options` from `plugins.json` / `runtimes.json`
 * and `runtime-packages/metadata.json`.
 */
export async function upgradePendingExtensions(
  stateDir: string,
  pending: readonly PendingExtensionUpdate[],
  deps: UpgradeExtensionsDeps = {},
): Promise<UpgradeExtensionResult[]> {
  const env = deps.env ?? process.env;
  const runAddPlugins = deps.addPlugins ?? addPluginEntries;
  const runAddRuntimes = deps.addRuntimes ?? addRuntimeEntries;
  const runUpsertRuntimeMeta = deps.upsertRuntimeMeta ?? upsertRuntimePackage;
  const results: UpgradeExtensionResult[] = [];

  for (const item of pending) {
    if (item.kind === 'plugin') {
      const { entries } = await readEntries(stateDir, env);
      const existing = entries.find((entry) => {
        if (entry.enabled === false) return false;
        if (entry.id === item.id) return true;
        if (entry.source && !isAbsolute(entry.source)) {
          return splitNpmSpec(entry.source).name === item.packageName;
        }
        return false;
      });
      if (!existing) {
        results.push({
          kind: 'plugin',
          id: item.id,
          packageName: item.packageName,
          targetVersion: item.latestVersion,
          preservedOptions: false,
          upgraded: false,
        });
        continue;
      }
      const rawRegistry = item.registry ?? existing.registry;
      const registry = rawRegistry ? sanitizeRegistryUrl(rawRegistry) : undefined;
      const options =
        existing.options && Object.keys(existing.options).length > 0 ? existing.options : undefined;
      await runAddPlugins(stateDir, [`${item.packageName}@${item.latestVersion}`], {
        upgrade: true,
        ...(registry ? { registry } : {}),
        ...(options ? { options } : {}),
        env,
      });
      results.push({
        kind: 'plugin',
        id: item.id,
        packageName: item.packageName,
        targetVersion: item.latestVersion,
        ...(registry ? { registry } : {}),
        preservedOptions: Boolean(options),
        upgraded: true,
      });
      continue;
    }

    // Runtime upgrade: preserve options for every runtimes.json entry backed by this package.
    const [{ entries: runtimeEntries }, metadata] = await Promise.all([
      readRuntimeEntries(stateDir, env),
      readRuntimePackageMetadata(stateDir),
    ]);
    const packagesRoot = runtimePackagesDir(stateDir).replaceAll('\\', '/');
    const marker = `/node_modules/${item.packageName}/`;
    const matchingEntries = runtimeEntries.filter((entry) => {
      const normalized = entry.module.replaceAll('\\', '/');
      return (
        normalized.includes(marker) ||
        normalized.startsWith(`${packagesRoot}/node_modules/${item.packageName}/`)
      );
    });
    if (matchingEntries.length === 0) {
      results.push({
        kind: 'runtime',
        id: item.id,
        packageName: item.packageName,
        targetVersion: item.latestVersion,
        preservedOptions: false,
        upgraded: false,
      });
      continue;
    }

    const rawRegistry = item.registry ?? metadata[item.packageName]?.registry;
    const registry = rawRegistry ? sanitizeRegistryUrl(rawRegistry) : undefined;
    let preservedAnyOptions = false;

    for (let idx = 0; idx < matchingEntries.length; idx++) {
      const entry = matchingEntries[idx];
      const options =
        entry.options && Object.keys(entry.options).length > 0 ? entry.options : undefined;
      if (options) preservedAnyOptions = true;
      await runAddRuntimes(stateDir, [`${item.packageName}@${item.latestVersion}`], {
        upgrade: idx === 0,
        ...(registry ? { registry } : {}),
        ...(options ? { options } : {}),
        env,
        ...(deps.npmRunner ? { npmRunner: deps.npmRunner } : {}),
      });
    }
    await runUpsertRuntimeMeta(stateDir, item.packageName, registry);
    results.push({
      kind: 'runtime',
      id: item.id,
      packageName: item.packageName,
      targetVersion: item.latestVersion,
      ...(registry ? { registry } : {}),
      preservedOptions: preservedAnyOptions,
      upgraded: true,
    });
  }

  return results;
}
