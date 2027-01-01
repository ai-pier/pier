import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { isAbsolute, join, resolve } from 'node:path';
import type { PierPlugin } from '@ai-pier/core/plugin';
import {
  formatPluginRemediationHint,
  readEntries,
  readEntriesIsolated,
  saveEntries,
  type PluginLoadFailure,
  type PluginManifestEntry,
} from './plugin-manifest.ts';
import {
  loadPluginModule,
  PluginLoadError,
  probePluginCommands,
  resolvePluginSkillBundles,
} from './plugin-module.ts';
import {
  builtinPluginAliases,
  expandBuiltinPluginAlias as expand,
  findOfficialPluginId,
  isBuiltinGroupingPlugin,
  resolveBundledOfficialPluginEntry,
  shouldUseBundledOfficialPlugin,
} from './bundled-plugins.ts';
import {
  createPluginManagement,
  type PluginManagement,
  type PluginManagementEntry,
  type PluginManagementInventory,
  type PluginManagementIssue,
} from './plugin-management.ts';
import { pluginDeclarations, pluginMetadata, pluginsConflict } from './plugin-metadata.ts';
import {
  cleanupUnusedInstallDirs,
  installPackage,
  redactSecrets,
  sanitizeRegistryUrl,
} from './plugin-packages.ts';
import type { NpmRunner } from './npm-command.ts';
import {
  resolvePackageEntry,
  resolveRegisteredOptions,
  NPM_SPEC_PATTERN,
  splitNpmSpec,
} from './runtimes.ts';

export {
  formatPluginRemediationHint,
  pluginsFile,
  type PluginFailureStage,
  type PluginLoadFailure,
  type PluginManifestEntry,
} from './plugin-manifest.ts';
export {
  ensurePluginDataDir,
  formatManagedSkillMarker,
  parseManagedSkillMarker,
  renderManagedSkillMarkdown,
  resolvePluginSkillBundles,
  validatePlugin,
  validateSkillReferencePath,
  type ManagedSkillMarker,
  type ResolvedPluginSkillBundle,
} from './plugin-module.ts';
export { cleanupUnusedInstallDirs, redactSecrets, sanitizeRegistryUrl };

export type {
  PluginManagement,
  PluginManagementEntry,
  PluginManagementInventory,
  PluginManagementIssue,
};

export { builtinPluginAliases, isBuiltinGroupingPlugin };

export interface LoadedPluginsResult {
  plugins: PierPlugin[];
  pluginCommands: ReadonlyMap<string, readonly string[]>;
  failures: PluginLoadFailure[];
  lazy: boolean;
  skippedCount: number;
}

async function resolveEnvPluginModule(rawSpec: string): Promise<string> {
  const expanded = expand(rawSpec.trim());
  if (!expanded) throw new Error('Empty plugin specifier in PIER_PLUGINS');
  if (isAbsolute(expanded)) {
    if (!existsSync(expanded)) {
      throw new Error('Missing plugin path from PIER_PLUGINS: ' + expanded);
    }
    return (await stat(expanded)).isDirectory() ? await resolvePackageEntry(expanded) : expanded;
  }
  const pkgName = npmSpec(expanded)?.name ?? expanded;
  const localDir = join(process.cwd(), 'node_modules', pkgName);
  if (existsSync(localDir) && (await stat(localDir)).isDirectory()) {
    return await resolvePackageEntry(localDir);
  }
  for (const anchor of [join(process.cwd(), 'package.json'), import.meta.url]) {
    try {
      const req = createRequire(anchor);
      return req.resolve(pkgName);
    } catch {
      /* try next resolver */
    }
  }
  throw new Error(
    `Cannot resolve plugin "${rawSpec}" from PIER_PLUGINS. Ensure it is installed (e.g. npm install ${pkgName}) or pass an absolute module path.`,
  );
}

interface LoadedPluginsDetailed extends LoadedPluginsResult {
  entries: PluginManifestEntry[];
  origins: Map<string, PluginManifestEntry>;
  envModules: Set<string>;
  blocked: Map<string, PierPlugin>;
}

export function pluginConflictFailure(
  active: readonly PierPlugin[],
  plugin: PierPlugin,
  entry?: PluginManifestEntry,
): PluginLoadFailure | undefined {
  const other = active.find((p) => pluginsConflict(plugin, p));
  if (!other) return;
  return {
    id: plugin.id,
    module: entry?.module ?? plugin.id,
    commands: entry?.commands,
    error: `Plugin ${plugin.id} conflicts with ${other.id}`,
    hint: `Run \`pier plugin remove ${plugin.id}\` or \`pier plugin remove ${other.id}\` and restart Pier.`,
    stage: 'load',
  };
}

export async function loadServerPluginsIsolated(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LoadedPluginsResult> {
  return loadPluginsIsolated(state, env);
}

export async function loadServerPlugins(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { onFailure?: (failure: PluginLoadFailure) => void } = {},
): Promise<PierPlugin[]> {
  const { plugins, failures } = await loadServerPluginsIsolated(state, env);
  for (const failure of failures) {
    if (opts.onFailure) {
      opts.onFailure(failure);
    } else {
      const target = failure.id ?? failure.module;
      const suffix =
        failure.hint && !failure.error.includes('pier plugin remove') ? ` ${failure.hint}` : '';
      console.error(`[pier] Warning: skipping plugin "${target}": ${failure.error}${suffix}`);
    }
  }
  return plugins;
}

export async function loadPluginsIsolated(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { command?: string } = {},
): Promise<LoadedPluginsResult> {
  const { plugins, pluginCommands, failures, lazy, skippedCount } = await loadPluginsDetailed(
    state,
    env,
    opts,
  );
  return { plugins, pluginCommands, failures, lazy, skippedCount };
}

export async function cleanupUnusedPluginInstallDirs(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string[]> {
  const { entries, failures } = await readEntriesIsolated(state, env);
  if (failures.length > 0) return [];
  return cleanupUnusedInstallDirs(state, entries);
}

export async function loadPluginHost(state: string, env: NodeJS.ProcessEnv = process.env) {
  const { plugins, failures, entries, origins, envModules, blocked } = await loadPluginsDetailed(
    state,
    env,
  );
  return {
    plugins,
    pluginFailures: failures,
    pluginManagement: createPluginManagement({
      state,
      env,
      aliases: builtinPluginAliases,
      active: plugins,
      blocked,
      origins,
      envModules,
      initial: entries,
      startupFailures: failures,
      readEntries,
      readEntriesIsolated,
      saveEntries,
      unregister,
      loadEntry: loadPluginModule,
      probeCommands: probePluginCommands,
      validateSkills: resolvePluginSkillBundles,
    }),
  };
}

async function loadPluginsDetailed(
  state: string,
  env: NodeJS.ProcessEnv = process.env,
  opts: { command?: string } = {},
): Promise<LoadedPluginsDetailed> {
  const { entries: manifest, failures } = await readEntriesIsolated(state, env);
  const entries = manifest.filter((entry) => entry.enabled !== false);
  const envSpecs = (env.PIER_PLUGINS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
  const canLazy =
    Boolean(opts.command) &&
    envSpecs.length === 0 &&
    entries.every((entry) => Array.isArray(entry.commands)) &&
    // A command in a blocked plugin must not bypass an earlier, unrelated command's declaration.
    !entries.some((a) => entries.some((b) => pluginsConflict(a, b)));

  let selectedEntries: PluginManifestEntry[];
  let skippedCount = 0;
  const envModules = new Set<string>();
  if (canLazy && opts.command) {
    selectedEntries = entries.filter((entry) => entry.commands!.includes(opts.command!));
    skippedCount = entries.length - selectedEntries.length;
  } else {
    selectedEntries = [...entries];
    const seenModules = new Set(manifest.map((entry) => entry.module));
    for (const spec of envSpecs) {
      try {
        const modulePath = await resolveEnvPluginModule(spec);
        envModules.add(modulePath);
        if (seenModules.has(modulePath)) continue;
        seenModules.add(modulePath);
        selectedEntries.push({ module: modulePath, source: spec });
      } catch (error) {
        failures.push({
          module: spec,
          error: error instanceof Error ? error.message : String(error),
          hint: formatPluginRemediationHint(spec),
          stage: 'resolve',
        });
      }
    }
  }

  const plugins: PierPlugin[] = [];
  const pluginCommands = new Map<string, readonly string[]>();
  const origins = new Map<string, PluginManifestEntry>();
  const blocked = new Map<string, PierPlugin>();
  for (const entry of selectedEntries) {
    try {
      const loaded = await loadPluginModule(entry);
      const plugin = entry.catalogSource
        ? { ...loaded, ...pluginDeclarations(loaded, entry) }
        : loaded;
      if (plugins.some((p) => p.id === plugin.id)) {
        failures.push({
          id: plugin.id,
          module: entry.module,
          commands: entry.commands,
          error: 'Duplicate plugin: ' + plugin.id,
          hint: formatPluginRemediationHint(plugin.id),
          stage: 'load',
        });
        continue;
      }
      origins.set(plugin.id, entry);
      const conflict = pluginConflictFailure(plugins, plugin, entry);
      if (conflict) {
        failures.push(conflict);
        blocked.set(plugin.id, plugin);
        continue;
      }
      if (entry.commands) pluginCommands.set(plugin.id, entry.commands);
      const options = Object.freeze(entry.options ?? {});
      plugins.push({
        ...plugin,
        server: plugin.server ? (host) => plugin.server!({ ...host, options }) : undefined,
        cli: plugin.cli ? (ctx) => plugin.cli!({ ...ctx, options }) : undefined,
      });
    } catch (error) {
      const pluginId = error instanceof PluginLoadError ? (error.pluginId ?? entry.id) : entry.id;
      const target = pluginId ?? entry.module;
      failures.push({
        ...(pluginId && { id: pluginId }),
        module: entry.module,
        ...(entry.commands && { commands: entry.commands }),
        error: error instanceof Error ? error.message : String(error),
        hint: formatPluginRemediationHint(target),
        stage: 'load',
      });
    }
  }
  return {
    plugins,
    pluginCommands,
    failures,
    lazy: canLazy,
    skippedCount,
    entries: manifest,
    origins,
    envModules,
    blocked,
  };
}

export async function listPluginEntries(state: string, env = process.env) {
  const { file, entries } = await readEntries(state, env);
  const summaries = [];
  for (const { options, details, enabled = true, ...fields } of entries) {
    const entry = { ...fields, enabled };
    if (!enabled) {
      summaries.push({ ...entry, ...details });
      continue;
    }
    try {
      const { name, id, version } = await loadPluginModule(entry);
      summaries.push({ ...entry, name, id, version });
    } catch (error) {
      const detectedId = error instanceof PluginLoadError ? error.pluginId : undefined;
      summaries.push({
        ...entry,
        ...(detectedId && !entry.id && { id: detectedId }),
        error: (error as Error).message,
      });
    }
  }
  return { file, entries: summaries };
}

function npmSpec(source?: string) {
  return source && NPM_SPEC_PATTERN.test(source) ? splitNpmSpec(source) : undefined;
}

function resolveInstallTarget(target: string, entries: PluginManifestEntry[], upgrade: boolean) {
  const local = existsSync(target);
  const expanded = local ? resolve(target) : expand(target);
  const requested = local ? undefined : npmSpec(expanded);
  if (!local && !requested) throw new Error('Invalid plugin package or missing local module');
  const existing = entries.find(
    (entry) =>
      entry.source === expanded ||
      entry.id === target ||
      (requested && npmSpec(entry.source)?.name === requested.name),
  );
  // An ID may refer to a differently named npm package. Preserve that identity
  // but release its saved pin when upgrading without an explicit version.
  let source = expanded;
  if (
    requested &&
    !requested.hasVersion &&
    existing?.id === target &&
    existing.source &&
    !isAbsolute(existing.source)
  ) {
    source = expand(existing.source);
    const saved = npmSpec(source);
    if (!saved) throw new Error('Invalid registered plugin package for ' + target);
    if (upgrade) source = saved.name;
  }
  return { local, expanded, existing, source };
}

type InstallOptions = {
  options?: Record<string, unknown>;
  upgrade?: boolean;
  registry?: string;
  env?: NodeJS.ProcessEnv;
  installTimeoutMs?: number;
  npmRunner?: NpmRunner;
};

async function install(
  state: string,
  source: string,
  opts: InstallOptions,
): Promise<PluginManifestEntry> {
  const local = isAbsolute(source);
  if (local && !/\.(tgz|tar\.gz)$/.test(source))
    return {
      module: (await stat(source)).isDirectory() ? await resolvePackageEntry(source) : source,
      source,
    };
  return installPackage(state, source, opts, async (entry) => {
    await resolvePluginSkillBundles(await loadPluginModule(entry));
    return entry;
  });
}

export async function addPluginEntries(
  state: string,
  targets: readonly string[],
  opts: InstallOptions = {},
) {
  if (!targets.length || (targets.length > 1 && opts.options !== undefined))
    throw new Error('Specify one plugin with --options');
  const explicitSavedRegistry = opts.registry ? sanitizeRegistryUrl(opts.registry) : undefined;
  const env = opts.env ?? process.env;
  const { entries, file } = await readEntries(state, env, true);
  const added = [];
  let restartRequired = false;
  for (const target of targets) {
    const { local, expanded, existing, source } = resolveInstallTarget(
      target,
      entries,
      opts.upgrade === true,
    );
    const officialId = local ? undefined : findOfficialPluginId(target, builtinPluginAliases);
    const useBundled = shouldUseBundledOfficialPlugin({
      local,
      officialId,
      existing,
      registry: opts.registry,
      upgrade: opts.upgrade,
      hasCustomNpmRunner: opts.npmRunner !== undefined,
    });
    const effectiveRegistry = useBundled ? undefined : (opts.registry ?? existing?.registry);
    const savedRegistry = useBundled
      ? undefined
      : (explicitSavedRegistry ??
        (effectiveRegistry ? sanitizeRegistryUrl(effectiveRegistry) : undefined));
    const reuseExisting = Boolean(
      !useBundled &&
      existing &&
      !opts.upgrade &&
      !local &&
      existing.source === expanded &&
      (!explicitSavedRegistry || explicitSavedRegistry === existing.registry) &&
      existsSync(existing.module),
    );
    const next = useBundled
      ? await resolveBundledOfficialPluginEntry(officialId!, builtinPluginAliases)
      : reuseExisting
        ? existing!
        : await install(state, source, {
            ...opts,
            ...(effectiveRegistry ? { registry: effectiveRegistry } : {}),
          });
    const plugin = await loadPluginModule(next);
    await resolvePluginSkillBundles(plugin);
    const { id, name } = plugin;
    const i = entries.findIndex(
      (e) =>
        e.id === id ||
        e.module === next.module ||
        (next.source !== undefined && e.source === next.source) ||
        (existing !== undefined && e === existing && (!e.id || e.id === id)),
    );
    const prevEntry = i >= 0 ? entries[i] : undefined;
    const effectiveOptions = resolveRegisteredOptions(opts.options, prevEntry?.options);
    const commands = await probePluginCommands(plugin, state, effectiveOptions, env);
    const entryRegistry =
      savedRegistry ?? (prevEntry?.registry && !local ? prevEntry.registry : undefined);
    const fromCatalog =
      prevEntry?.catalogSource &&
      prevEntry.source === next.source &&
      prevEntry.registry === entryRegistry;
    const metadata = pluginMetadata(plugin, fromCatalog ? prevEntry : undefined);
    const { hasServer, hasWeb, hasNode } = metadata;
    if (
      hasServer ||
      hasWeb ||
      hasNode ||
      prevEntry?.hasServer ||
      prevEntry?.hasWeb ||
      prevEntry?.hasNode
    ) {
      restartRequired = true;
    }
    const entry: PluginManifestEntry = {
      module: next.module,
      ...metadata,
      ...(prevEntry?.enabled !== undefined && { enabled: prevEntry.enabled }),
      ...(fromCatalog && { catalogSource: prevEntry.catalogSource }),
      ...(next.source !== undefined && { source: next.source }),
      ...(effectiveOptions !== undefined && { options: effectiveOptions }),
      ...(entryRegistry !== undefined && { registry: entryRegistry }),
      ...(commands !== undefined && { commands }),
    };
    if (i >= 0) entries[i] = entry;
    else entries.push(entry);
    added.push({
      id,
      name,
      module: entry.module,
      updated: i >= 0,
      hasServer,
      hasWeb,
      hasNode,
      ...(commands !== undefined && { commands }),
      ...(entryRegistry !== undefined && { registry: entryRegistry }),
    });
  }
  await saveEntries(file, entries);
  // Keep previous install-* dirs intact when a live daemon restart is required so
  // in-memory plugin asset routes never 500 during the hot-upgrade window; daemon
  // boot sweeps unused dirs after loading the active manifest.
  const cleanedInstallDirs = restartRequired ? [] : await cleanupUnusedInstallDirs(state, entries);
  return {
    file,
    added,
    restartRequired,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
  };
}

async function unregister(
  state: string,
  file: string,
  entries: PluginManifestEntry[],
  entry: PluginManifestEntry,
  opts: { cleanup?: boolean } = {},
) {
  const index = entries.indexOf(entry);
  if (index < 0) throw new Error('Plugin registration changed');
  entries.splice(index, 1);
  await saveEntries(file, entries);
  return opts.cleanup === false ? [] : cleanupUnusedInstallDirs(state, entries);
}

export async function removePluginEntry(state: string, target: string, env = process.env) {
  const { file, entries } = await readEntries(state, env);
  const expanded = expand(target);
  const officialId = findOfficialPluginId(target, builtinPluginAliases);
  let index = entries.findIndex(
    (e) =>
      e.id === target ||
      (officialId !== undefined && e.id === officialId) ||
      e.module === resolve(target) ||
      e.source === resolve(target) ||
      e.source === expanded ||
      npmSpec(e.source)?.name === expanded,
  );
  let detectedId: string | undefined;
  if (index < 0 && entries.some((e) => !e.id)) {
    const listed = await listPluginEntries(state, env);
    index = listed.entries.findIndex((e) => e.id === target);
    if (index >= 0) detectedId = listed.entries[index]?.id;
  }
  if (index < 0) throw new Error('Plugin not registered: ' + target);
  const removedEntry = entries[index];
  let removedId = removedEntry.id ?? detectedId;
  let restartRequired: boolean;
  if (removedEntry.enabled === false) restartRequired = false;
  else if (
    removedEntry.hasServer !== undefined ||
    removedEntry.hasWeb !== undefined ||
    removedEntry.hasNode !== undefined
  ) {
    restartRequired = Boolean(
      removedEntry.hasServer || removedEntry.hasWeb || removedEntry.hasNode,
    );
  } else {
    try {
      const loaded = await loadPluginModule(removedEntry);
      removedId ??= loaded.id;
      restartRequired = Boolean(loaded.server || loaded.web || loaded.node);
    } catch (error) {
      if (!removedId && error instanceof PluginLoadError) removedId = error.pluginId;
      restartRequired = true;
    }
  }
  if (!removedId && removedEntry.enabled !== false) {
    try {
      removedId = (await loadPluginModule(removedEntry)).id;
    } catch (error) {
      if (error instanceof PluginLoadError) removedId = error.pluginId;
    }
  }
  const cleanedInstallDirs = await unregister(state, file, entries, removedEntry, {
    cleanup: !restartRequired,
  });
  return {
    file,
    removed: target,
    ...(removedId && { id: removedId }),
    remaining: entries.length,
    restartRequired,
    ...(cleanedInstallDirs.length > 0 && { cleanedInstallDirs }),
  };
}
