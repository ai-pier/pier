import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PierError } from '@ai-pier/core';
import type { PierPlugin } from '@ai-pier/core/plugin';
import { bundledPluginDisplay } from '../../../plugins/catalog.ts';
import { resolvePackageEntry, splitNpmSpec } from './runtimes.ts';
import type { PluginFailureStage, PluginLoadFailure, PluginManifestEntry } from './plugins.ts';

export type OfficialPluginId = keyof typeof bundledPluginDisplay;

export type PluginChange =
  | { action: 'install'; id: string; replaceConflicts?: boolean }
  | { action: 'remove'; id: string };

type PluginExclusivity = Pick<PierPlugin, 'id' | 'conflicts' | 'exclusiveCapabilities'>;

export function pluginsConflict(
  a: Partial<PluginExclusivity>,
  b: Partial<PluginExclusivity>,
): boolean {
  if (!a.id || !b.id || a.id === b.id) return false;
  return Boolean(
    a.conflicts?.includes(b.id) ||
    b.conflicts?.includes(a.id) ||
    a.exclusiveCapabilities?.some((name) => b.exclusiveCapabilities?.includes(name)),
  );
}

export function pluginDeclarations(
  plugin?: Pick<PierPlugin, 'conflicts' | 'exclusiveCapabilities'>,
) {
  return {
    ...(plugin?.conflicts && { conflicts: [...plugin.conflicts] }),
    ...(plugin?.exclusiveCapabilities && {
      exclusiveCapabilities: [...plugin.exclusiveCapabilities],
    }),
  };
}

export interface PluginManagementIssue {
  error: string;
  hint?: string;
  stage?: PluginFailureStage;
}

export interface PluginManagementEntry extends PluginExclusivity {
  conflictingInstalledIds?: readonly string[];
  name: string;
  version?: string;
  description?: string;
  display?: (typeof bundledPluginDisplay)[OfficialPluginId];
  installed: boolean;
  active: boolean;
  managed: boolean;
  official: boolean;
  hasServer?: boolean;
  hasWeb?: boolean;
  hasNode?: boolean;
  cliOnly?: boolean;
  commands?: readonly string[];
  issue?: PluginManagementIssue;
}

export interface PluginManagementInventory {
  plugins: PluginManagementEntry[];
  restartRequired: boolean;
  issues?: PluginManagementIssue[];
}

export type PluginManagement = (
  change?: PluginChange,
  runtimeFailures?: readonly PluginLoadFailure[],
) => Promise<PluginManagementInventory>;

export interface PluginManagementDeps {
  state: string;
  env: NodeJS.ProcessEnv;
  aliases: Readonly<Record<OfficialPluginId, string>>;
  active: readonly PierPlugin[];
  blocked?: ReadonlyMap<string, PierPlugin>;
  origins: ReadonlyMap<string, PluginManifestEntry>;
  envModules: ReadonlySet<string>;
  initial: readonly PluginManifestEntry[];
  startupFailures: readonly PluginLoadFailure[];
  readEntries: (
    state: string,
    env?: NodeJS.ProcessEnv,
    install?: boolean,
  ) => Promise<{ file: string; entries: PluginManifestEntry[] }>;
  readEntriesIsolated: (
    state: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ file: string; entries: PluginManifestEntry[]; failures: PluginLoadFailure[] }>;
  saveEntries: (file: string, entries: PluginManifestEntry[]) => Promise<void>;
  loadEntry: (entry: PluginManifestEntry) => Promise<PierPlugin>;
  probeCommands: (
    plugin: PierPlugin,
    state: string,
    options: Record<string, unknown> | undefined,
    env: NodeJS.ProcessEnv,
  ) => Promise<string[] | undefined>;
  redactSecrets: (text: string) => string;
}

function isCliOnlyManifestEntry(entry: PluginManifestEntry): boolean {
  return entry.hasServer === false && entry.hasWeb === false && entry.hasNode !== true;
}

function daemonManifestFingerprint(entries: readonly PluginManifestEntry[]): string {
  return JSON.stringify(entries.filter((entry) => !isCliOnlyManifestEntry(entry)));
}

function deduplicateFailures(
  sources: readonly (readonly PluginLoadFailure[] | undefined)[],
): PluginLoadFailure[] {
  const seen = new Set<string>();
  const out: PluginLoadFailure[] = [];
  for (const list of sources) {
    if (!list) continue;
    for (const item of list) {
      const key = `${item.stage ?? ''}\0${item.id ?? ''}\0${item.module}\0${item.error}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(item);
    }
  }
  return out;
}

function toManagementIssue(
  failure: PluginLoadFailure,
  redactSecrets: (text: string) => string,
): PluginManagementIssue {
  return {
    error: redactSecrets(failure.error),
    ...(failure.hint && { hint: redactSecrets(failure.hint) }),
    ...(failure.stage && { stage: failure.stage }),
  };
}

export function createPluginManagement(deps: PluginManagementDeps): PluginManagement {
  const officialIds = Object.keys(deps.aliases) as OfficialPluginId[];
  const startupFingerprint = daemonManifestFingerprint(deps.initial);

  // Web installs only select packaged code from this CLI. Never resolve a request against cwd or npm.
  async function bundledPlugin(id: OfficialPluginId) {
    const root = fileURLToPath(new URL('../../../plugins/' + id + '/', import.meta.url));
    try {
      const module = existsSync(join(root, 'package.json'))
        ? await resolvePackageEntry(root)
        : fileURLToPath(import.meta.resolve(deps.aliases[id]));
      const probeEntry: PluginManifestEntry = { id, module, source: module };
      const plugin = await deps.loadEntry(probeEntry);
      const entry: PluginManifestEntry = {
        ...probeEntry,
        ...pluginDeclarations(plugin),
        hasServer: typeof plugin.server === 'function',
        hasWeb: Boolean(plugin.web),
        hasNode: typeof plugin.node === 'function',
      };
      return { entry, plugin };
    } catch {
      return undefined;
    }
  }

  async function isOfficialEntry(id: OfficialPluginId, entry: PluginManifestEntry) {
    const name = deps.aliases[id];
    if (entry.source && splitNpmSpec(entry.source).name === name) return true;
    // CLI tarball and local package registrations can have an absolute source.
    const root = dirname(dirname(entry.module));
    try {
      const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
      return pkg.name === name && (await resolvePackageEntry(root)) === entry.module;
    } catch {
      return false;
    }
  }

  async function run(
    change?: PluginChange,
    runtimeFailures?: readonly PluginLoadFailure[],
  ): Promise<PluginManagementInventory> {
    if (change && !Object.hasOwn(deps.aliases, change.id))
      throw new PierError('plugin_not_found', '未找到可管理的官方插件。', 404);

    let file: string;
    let entries: PluginManifestEntry[];
    let readFailures: PluginLoadFailure[] = [];
    if (change) {
      ({ file, entries } = await deps.readEntries(deps.state, deps.env));
    } else {
      ({
        file,
        entries,
        failures: readFailures,
      } = await deps.readEntriesIsolated(deps.state, deps.env));
    }

    const allFailures = deduplicateFailures([deps.startupFailures, runtimeFailures, readFailures]);
    const before = JSON.stringify(entries);
    const registered = new Map<string, PluginManifestEntry>();
    const unmatchedIssues: PluginManagementIssue[] = [];

    for (const entry of entries) {
      const id =
        entry.id ??
        deps.active.find((p) => deps.origins.get(p.id)?.module === entry.module)?.id ??
        allFailures.find((f) => f.module === entry.module && f.id)?.id;
      if (!id || registered.has(id)) {
        if (change) {
          throw new PierError('plugin_config_changed', '插件配置已变更，请重启服务后再试。', 409);
        }
        unmatchedIssues.push({
          error: id
            ? `插件配置存在重复条目（${id}），请检查 plugins.json 或重启服务。`
            : '插件配置已变更或存在未识别条目，请重启服务后再试。',
          stage: 'load',
        });
        continue;
      }
      registered.set(id, entry);
    }

    const ids = new Set<string>([...officialIds, ...deps.origins.keys(), ...registered.keys()]);
    for (const failure of allFailures) {
      if (failure.id) ids.add(failure.id);
    }

    const matchedFailures = new Set<PluginLoadFailure>();
    const plugins: PluginManagementEntry[] = [];

    for (const id of ids) {
      const current = deps.active.find((p) => p.id === id);
      const origin = deps.origins.get(id);
      const entry = registered.get(id);
      const source = entry ?? origin;
      const known = officialIds.find((key) => key === id);
      const official = !!known && (!source || (await isOfficialEntry(known, source)));
      const bundle = known && official && !current ? await bundledPlugin(known) : undefined;
      const available = origin ?? bundle?.entry;
      const managed =
        official && !(origin && deps.envModules.has(origin.module)) && !!(entry || available);
      let installed = !!entry;

      if (change?.id === id) {
        if (!managed)
          throw new PierError('plugin_unavailable', '该插件由外部加载或当前安装包不可用。', 409);
        installed = change.action === 'install';
        if (installed && !entry && available) {
          let toSave = available;
          if (!toSave.commands && bundle?.plugin) {
            const commands = await deps.probeCommands(
              bundle.plugin,
              deps.state,
              toSave.options,
              deps.env,
            );
            if (commands !== undefined) toSave = { ...toSave, commands };
          }
          entries.push(toSave);
        }
        if (!installed && entry) entries.splice(entries.indexOf(entry), 1);
      }

      const matchedFailure = allFailures.find(
        (f) => f.id === id || (source?.module !== undefined && f.module === source.module),
      );
      if (matchedFailure) matchedFailures.add(matchedFailure);
      const issue = matchedFailure
        ? toManagementIssue(matchedFailure, deps.redactSecrets)
        : undefined;

      const metadata = current ?? deps.blocked?.get(id) ?? bundle?.plugin;
      const hasServer =
        current !== undefined
          ? typeof current.server === 'function'
          : entry?.hasServer !== undefined
            ? entry.hasServer
            : bundle?.plugin !== undefined
              ? typeof bundle.plugin.server === 'function'
              : undefined;
      const hasWeb =
        current !== undefined
          ? Boolean(current.web)
          : entry?.hasWeb !== undefined
            ? entry.hasWeb
            : bundle?.plugin !== undefined
              ? Boolean(bundle.plugin.web)
              : undefined;
      const hasNode =
        current !== undefined
          ? typeof current.node === 'function'
          : entry?.hasNode !== undefined
            ? entry.hasNode
            : bundle?.plugin !== undefined
              ? typeof bundle.plugin.node === 'function'
              : undefined;
      const cliOnly = hasServer === false && hasWeb === false && hasNode !== true;
      const serverOrLoadFailed =
        issue !== undefined &&
        (issue.stage === 'resolve' || issue.stage === 'load' || issue.stage === 'server');
      const active = serverOrLoadFailed
        ? false
        : cliOnly
          ? (installed || Boolean(origin && deps.envModules.has(origin.module))) && !issue
          : Boolean(current);
      if (!known && !installed && !active && !issue) continue;
      const commands = entry?.commands ?? origin?.commands;

      plugins.push({
        id,
        name: metadata?.name ?? id,
        ...(metadata?.version !== undefined && { version: metadata.version }),
        ...(metadata?.description !== undefined && { description: metadata.description }),
        ...pluginDeclarations(metadata ?? entry),
        ...(known && official && { display: bundledPluginDisplay[known] }),
        installed,
        active,
        managed,
        official,
        ...(hasServer !== undefined && { hasServer }),
        ...(hasWeb !== undefined && { hasWeb }),
        ...(hasNode !== undefined && { hasNode }),
        ...(cliOnly && { cliOnly: true }),
        ...(commands?.length ? { commands } : {}),
        ...(issue && { issue }),
      });
    }

    // Compare the proposed manifest, including installs pending restart and externally loaded active plugins.
    const conflictingEntries = (target: PluginManagementEntry) =>
      plugins.filter(
        (p) => (p.installed || (p.active && !p.managed)) && pluginsConflict(target, p),
      );
    if (change?.action === 'install') {
      const target = plugins.find((p) => p.id === change.id)!;
      const conflicts = conflictingEntries(target);
      if (conflicts.length && change.replaceConflicts !== true) {
        throw new PierError(
          'plugin_conflict',
          `插件 ${target.id} 与已安装的 ${conflicts.map((p) => p.id).join(', ')} 互斥。`,
          409,
        );
      }
      const unmanaged = conflicts.filter((p) => !p.managed);
      if (unmanaged.length) {
        throw new PierError(
          'plugin_unavailable',
          `冲突插件 ${unmanaged.map((p) => p.id).join(', ')} 由外部配置管理，请先通过原配置移除后再安装 ${target.id}。`,
          409,
        );
      }
      for (const conflict of conflicts) {
        const entry = registered.get(conflict.id);
        if (entry) entries.splice(entries.indexOf(entry), 1);
        conflict.installed = false;
        if (conflict.cliOnly) conflict.active = false;
      }
    }
    for (const plugin of plugins) {
      const conflicts = conflictingEntries(plugin);
      if (conflicts.length) plugin.conflictingInstalledIds = conflicts.map((p) => p.id);
    }

    for (const failure of allFailures) {
      if (!matchedFailures.has(failure)) {
        unmatchedIssues.push(toManagementIssue(failure, deps.redactSecrets));
      }
    }

    const after = change ? JSON.stringify(entries) : before;
    if (before !== after) await deps.saveEntries(file, entries);
    const restartRequired = daemonManifestFingerprint(entries) !== startupFingerprint;
    return {
      plugins,
      restartRequired,
      ...(unmatchedIssues.length > 0 && { issues: unmatchedIssues }),
    };
  }

  // Serialize the complete manifest read-modify-write, including recovery after a rejected request.
  let ready = Promise.resolve();
  return (change, runtimeFailures) => {
    const result = ready.then(() => run(change, runtimeFailures));
    ready = result.then(
      () => {},
      () => {},
    );
    return result;
  };
}
