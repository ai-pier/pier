import { isAbsolute } from 'node:path';
import type { AutoUpdateExtensionKind } from '@ai-pier/core';
import type { PendingExtensionUpdate } from './auto-update-config.ts';
import {
  assertSafeRegistryUrl,
  assertSafeRegistryUrlResolved,
  type LookupLike,
} from './auto-update-checker.ts';
import { extractManagedProviderExtensionPackage } from './auto-update-discovery.ts';
import { DEFAULT_NPM_INSTALL_TIMEOUT_MS } from './npm-command.ts';
import { readEntries } from './plugin-manifest.ts';
import { addPluginEntries } from './plugins.ts';
import {
  addProviderExtensionEntries,
  readProviderExtensionEntries,
} from './provider-extensions.ts';
import { readRuntimePackageMetadata, upsertRuntimePackage } from './runtime-package-metadata.ts';
import {
  addRuntimeEntries,
  readRuntimeEntries,
  runtimePackagesDir,
  splitNpmSpec,
  type NpmRunner,
} from './runtimes.ts';

export const AUTO_UPDATE_EXTENSION_INSTALL_TIMEOUT_MS = DEFAULT_NPM_INSTALL_TIMEOUT_MS;

export interface UpgradeExtensionResult {
  kind: AutoUpdateExtensionKind;
  id: string;
  packageName: string;
  targetVersion: string;
  registry?: string;
  preservedOptions: boolean;
  upgraded: boolean;
  error?: string;
}

export interface UpgradeExtensionsDeps {
  env?: NodeJS.ProcessEnv;
  installTimeoutMs?: number;
  lookupImpl?: LookupLike;
  addPlugins?: typeof addPluginEntries;
  addRuntimes?: typeof addRuntimeEntries;
  addProviderExtensions?: typeof addProviderExtensionEntries;
  upsertRuntimeMeta?: typeof upsertRuntimePackage;
  npmRunner?: NpmRunner;
}

/**
 * Upgrades pending plugins, runtimes, and provider extensions while preserving
 * each extension's live recorded `registry` and `--options` from `plugins.json`,
 * `runtimes.json` + `runtime-packages/metadata.json`, and `provider-extensions.json`.
 *
 * Fault-isolated: a single extension install failure is captured on its result
 * without aborting the remaining extensions or the CLI upgrade.
 */
export async function upgradePendingExtensions(
  stateDir: string,
  pending: readonly PendingExtensionUpdate[],
  deps: UpgradeExtensionsDeps = {},
): Promise<UpgradeExtensionResult[]> {
  const timeoutMs = deps.installTimeoutMs ?? AUTO_UPDATE_EXTENSION_INSTALL_TIMEOUT_MS;
  const env: NodeJS.ProcessEnv = deps.env ?? process.env;
  const runAddPlugins = deps.addPlugins ?? addPluginEntries;
  const runAddRuntimes = deps.addRuntimes ?? addRuntimeEntries;
  const runAddProviderExtensions = deps.addProviderExtensions ?? addProviderExtensionEntries;
  const runUpsertRuntimeMeta = deps.upsertRuntimeMeta ?? upsertRuntimePackage;
  const results: UpgradeExtensionResult[] = [];

  for (const item of pending) {
    try {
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
        // Prefer live installed registry from plugins.json over stale cached pending item.
        const rawRegistry = existing.registry ?? item.registry;
        const shouldResolveDns = Boolean(deps.lookupImpl) || !deps.addPlugins;
        const registry = rawRegistry
          ? shouldResolveDns
            ? await assertSafeRegistryUrlResolved(rawRegistry, { lookupImpl: deps.lookupImpl })
            : assertSafeRegistryUrl(rawRegistry)
          : undefined;
        const options =
          existing.options && Object.keys(existing.options).length > 0
            ? existing.options
            : undefined;
        await runAddPlugins(stateDir, [`${item.packageName}@${item.latestVersion}`], {
          upgrade: true,
          ...(registry ? { registry } : {}),
          ...(options ? { options } : {}),
          installTimeoutMs: timeoutMs,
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

      if (item.kind === 'provider-extension') {
        const { entries } = await readProviderExtensionEntries(stateDir, env);
        const existing =
          entries.find(
            (entry) => extractManagedProviderExtensionPackage(stateDir, entry) === item.packageName,
          ) ??
          entries.find(
            (entry) =>
              entry.id === item.id &&
              Boolean(extractManagedProviderExtensionPackage(stateDir, entry)),
          );
        if (!existing) {
          results.push({
            kind: 'provider-extension',
            id: item.id,
            packageName: item.packageName,
            targetVersion: item.latestVersion,
            preservedOptions: false,
            upgraded: false,
          });
          continue;
        }
        // Prefer live recorded registry from provider-extensions.json over stale cached pending item.
        const rawRegistry = existing.registry ?? item.registry;
        const shouldResolveDns = Boolean(deps.lookupImpl) || !deps.addProviderExtensions;
        const registry = rawRegistry
          ? shouldResolveDns
            ? await assertSafeRegistryUrlResolved(rawRegistry, { lookupImpl: deps.lookupImpl })
            : assertSafeRegistryUrl(rawRegistry)
          : undefined;
        const options =
          existing.options && Object.keys(existing.options).length > 0
            ? existing.options
            : undefined;
        await runAddProviderExtensions(stateDir, [`${item.packageName}@${item.latestVersion}`], {
          upgrade: true,
          ...(registry ? { registry } : {}),
          ...(options ? { options } : {}),
          installTimeoutMs: timeoutMs,
          env,
          ...(deps.npmRunner ? { npmRunner: deps.npmRunner } : {}),
        });
        results.push({
          kind: 'provider-extension',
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

      // Prefer live recorded registry from runtime-packages/metadata.json over stale cache.
      const rawRegistry = metadata[item.packageName]?.registry ?? item.registry;
      const shouldResolveDns = Boolean(deps.lookupImpl) || !deps.addRuntimes;
      const registry = rawRegistry
        ? shouldResolveDns
          ? await assertSafeRegistryUrlResolved(rawRegistry, { lookupImpl: deps.lookupImpl })
          : assertSafeRegistryUrl(rawRegistry)
        : undefined;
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
          installTimeoutMs: timeoutMs,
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
    } catch (error) {
      results.push({
        kind: item.kind,
        id: item.id,
        packageName: item.packageName,
        targetVersion: item.latestVersion,
        preservedOptions: false,
        upgraded: false,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 512),
      });
    }
  }

  return results;
}
