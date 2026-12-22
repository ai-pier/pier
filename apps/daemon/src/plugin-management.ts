import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PierError } from '@ai-pier/core';
import type { PierPlugin, PluginScope } from '@ai-pier/core/plugin';
import { bundledPluginDisplay } from '../../../plugins/catalog.ts';
import {
  pluginCatalog,
  type CatalogOffer,
  type CatalogSource,
  type PluginSource,
  type SourceChange,
} from './plugin-catalog.ts';
import { installPackage, redactSecrets, sanitizeRegistryUrl } from './plugin-packages.ts';
import {
  daemonManifestFingerprint,
  features,
  isCliOnly,
  pluginDeclarations,
  pluginMetadata,
  pluginsConflict,
  type PluginExclusivity,
} from './plugin-metadata.ts';
import { resolvePackageEntry, splitNpmSpec } from './runtimes.ts';
import type { PluginFailureStage, PluginLoadFailure, PluginManifestEntry } from './plugins.ts';

export type OfficialPluginId = keyof typeof bundledPluginDisplay;
type EntryChange =
  | {
      action: 'install';
      id: string;
      replaceConflicts?: boolean;
      sourceId?: string;
      revision?: string;
    }
  | { action: 'enable'; id: string; replaceConflicts?: boolean }
  | { action: 'disable' | 'remove'; id: string };
export type PluginChange = EntryChange | SourceChange;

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
  descriptionZh?: string;
  display?: (typeof bundledPluginDisplay)[OfficialPluginId];
  installed: boolean;
  enabled: boolean;
  active: boolean;
  managed: boolean;
  official: boolean;
  originKind: CatalogSource['kind'] | 'local';
  catalogSource?: CatalogSource;
  revision?: string;
  hasServer?: boolean;
  hasWeb?: boolean;
  hasNode?: boolean;
  scope?: PluginScope;
  cliOnly?: boolean;
  commands?: readonly string[];
  issue?: PluginManagementIssue;
}

export interface PluginManagementInventory {
  plugins: PluginManagementEntry[];
  sources: PluginSource[];
  restartRequired: boolean;
  /** Decorated by HTTP routes; the factory itself never reports the capability. */
  canSelfRestart?: boolean;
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
  ) => Promise<{ file: string; entries: PluginManifestEntry[] }>;
  readEntriesIsolated: (
    state: string,
    env?: NodeJS.ProcessEnv,
  ) => Promise<{ file: string; entries: PluginManifestEntry[]; failures: PluginLoadFailure[] }>;
  saveEntries: (file: string, entries: PluginManifestEntry[]) => Promise<void>;
  unregister: (
    state: string,
    file: string,
    entries: PluginManifestEntry[],
    entry: PluginManifestEntry,
  ) => Promise<string[]>;
  loadEntry: (entry: PluginManifestEntry) => Promise<PierPlugin>;
  probeCommands: (
    plugin: PierPlugin,
    state: string,
    options: Record<string, unknown> | undefined,
    env: NodeJS.ProcessEnv,
  ) => Promise<string[] | undefined>;
  validateSkills: (plugin: PierPlugin) => Promise<unknown>;
}

function toIssue(failure: PluginLoadFailure): PluginManagementIssue {
  return {
    error: redactSecrets(failure.error),
    ...(failure.hint && { hint: redactSecrets(failure.hint) }),
    stage: failure.stage,
  };
}

function selectOffer(offers: CatalogOffer[], change: Extract<EntryChange, { action: 'install' }>) {
  const matches = offers.filter(
    (o) =>
      o.plugin.id === change.id &&
      (change.sourceId === undefined || change.sourceId === o.catalogSource.id),
  );
  if (!matches.length) throw new PierError('plugin_not_found', '订阅源中未找到该插件。', 404);
  if (matches.length !== 1)
    throw new PierError('ambiguous_plugin', '多个目录提供此插件，请指定来源。', 409);
  const offer = matches[0];
  if (offer.stale || (change.revision !== undefined && change.revision !== offer.revision))
    throw new PierError('catalog_changed', '目录已变更或刷新失败，请刷新后重新确认。', 409);
  return offer;
}

export function createPluginManagement(deps: PluginManagementDeps): PluginManagement {
  const { state, env, aliases, origins, envModules } = deps;
  const officialIds = Object.keys(aliases) as OfficialPluginId[];
  const active = new Map(deps.active.map((p) => [p.id, p]));
  const byModule = new Map<string, PierPlugin>();
  for (const [id, entry] of origins) {
    const plugin = active.get(id) ?? deps.blocked?.get(id);
    if (plugin) byModule.set(entry.module, plugin);
  }
  const startupFingerprint = daemonManifestFingerprint(deps.initial, byModule);
  const knownId = (id: string): id is OfficialPluginId => Object.hasOwn(aliases, id);
  const external = (id: string) => envModules.has(origins.get(id)?.module ?? '');

  async function bundledPlugin(id: OfficialPluginId) {
    const candidates = [
      fileURLToPath(new URL('../../../plugins/' + id + '/', import.meta.url)),
      fileURLToPath(new URL('../../../../plugins/' + id + '/', import.meta.url)),
    ];
    const root = candidates.find((candidate) => existsSync(join(candidate, 'package.json')));
    const module = root
      ? await resolvePackageEntry(root)
      : fileURLToPath(import.meta.resolve(aliases[id]));
    const entry = { id, module, source: module };
    const plugin = await deps.loadEntry(entry);
    return { entry, plugin };
  }

  async function isOfficialEntry(id: OfficialPluginId, entry: PluginManifestEntry) {
    if (entry.catalogSource) return false;
    const name = aliases[id];
    if (entry.source && splitNpmSpec(entry.source).name === name) return true;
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
    runtimeFailures: readonly PluginLoadFailure[] = [],
  ): Promise<PluginManagementInventory> {
    let mutation: EntryChange | undefined;
    let sourceChange: SourceChange | undefined;
    if (
      change?.action === 'addSource' ||
      change?.action === 'removeSource' ||
      change?.action === 'refreshSources'
    )
      sourceChange = change;
    else mutation = change;
    const {
      file,
      entries,
      failures: readFailures,
    } = mutation
      ? { ...(await deps.readEntries(state, env)), failures: [] }
      : await deps.readEntriesIsolated(state, env);
    const { sources, offers } = await pluginCatalog(
      state,
      sourceChange,
      Boolean(mutation && (mutation.action !== 'install' || knownId(mutation.id))),
    );
    const failures = [
      ...new Map(
        [...deps.startupFailures, ...runtimeFailures, ...readFailures].map((f) => [
          JSON.stringify(f),
          f,
        ]),
      ).values(),
    ];
    const issues: PluginManagementIssue[] = [];
    const registered = new Map<string, PluginManifestEntry>();
    for (const entry of entries) {
      const id =
        entry.id ??
        byModule.get(entry.module)?.id ??
        failures.find((f) => f.module === entry.module && f.id)?.id;
      if (!id || registered.has(id)) {
        if (mutation)
          throw new PierError(
            'plugin_config_changed',
            '请检查 plugins.json 中的重复或未识别条目。',
            409,
          );
        issues.push({ error: '请检查 plugins.json 中的重复或未识别条目。', stage: 'load' });
        continue;
      }
      registered.set(id, entry);
    }
    function declarations(entry: PluginManifestEntry) {
      return pluginDeclarations(
        byModule.get(entry.module) ?? entry,
        entry.catalogSource ? entry : undefined,
      );
    }
    function setEnabled(id: string, enabled: boolean) {
      const entry = registered.get(id);
      if (!entry) throw new PierError('plugin_not_found', '未登记该插件。', 404);
      // Save identity, capabilities and conflicts for legacy entries before they stop loading.
      const plugin = byModule.get(entry.module);
      if (plugin && !entry.details)
        Object.assign(entry, pluginMetadata(plugin, entry.catalogSource ? entry : undefined));
      entry.id = id;
      entry.enabled = enabled;
    }
    function conflictsFor(target: PluginExclusivity) {
      const peers = new Map(registered);
      for (const [id, entry] of origins) if (external(id)) peers.set(id, entry);
      return [...peers]
        .filter(
          ([id, entry]) =>
            entry.enabled !== false && pluginsConflict(target, { id, ...declarations(entry) }),
        )
        .map(([id]) => id);
    }
    function checkConflicts(target: PluginExclusivity, replace = false) {
      const conflicts = conflictsFor(target);
      const names = conflicts.join(', ');
      if (conflicts.length && !replace)
        throw new PierError('plugin_conflict', `插件 ${target.id} 与 ${names} 互斥。`, 409);
      if (conflicts.some(external))
        throw new PierError('plugin_unavailable', `冲突插件由外部配置管理（${names}）。`, 409);
      return conflicts;
    }
    function switchTo(target: PluginExclusivity, replace = false) {
      for (const id of checkConflicts(target, replace)) setEnabled(id, false);
    }

    async function enable(id: string, entry: PluginManifestEntry, replaceConflicts?: boolean) {
      if (!entry.details && !byModule.has(entry.module)) {
        const plugin = await deps.loadEntry(entry);
        Object.assign(entry, pluginMetadata(plugin, entry.catalogSource ? entry : undefined));
      }
      switchTo({ id, ...declarations(entry) }, replaceConflicts);
      setEnabled(id, true);
      await deps.saveEntries(file, entries);
    }

    async function apply(action: EntryChange) {
      const { id } = action;
      const entry = registered.get(id);
      if (external(id) || (entry && envModules.has(entry.module)))
        throw new PierError('plugin_unavailable', '该插件由 PIER_PLUGINS 管理。', 409);
      if (action.action !== 'install') {
        if (!entry) throw new PierError('plugin_not_found', '未登记该插件。', 404);
        if (action.action === 'remove') {
          registered.delete(id);
          await deps.unregister(state, file, entries, entry);
          return;
        }
        if (action.action === 'enable') return enable(id, entry, action.replaceConflicts);
        setEnabled(id, false);
        await deps.saveEntries(file, entries);
        return;
      }

      if (knownId(id) && action.sourceId !== undefined)
        throw new PierError('plugin_not_found', '内置插件仅从 CLI 安装。', 404);
      if (entry && knownId(id) && !(await isOfficialEntry(id, entry)))
        throw new PierError('plugin_unavailable', '同名本地插件已登记。', 409);
      const target = knownId(id) ? id : selectOffer(offers, action);
      const offer = typeof target === 'string' ? undefined : target;
      if (entry) {
        if (offer && entry.catalogSource?.id !== offer.catalogSource.id)
          throw new PierError('plugin_unavailable', '已登记不同来源的同名插件。', 409);
        return enable(id, entry, action.replaceConflicts);
      }

      const { replaceConflicts } = action;
      async function register(base: PluginManifestEntry, plugin: PierPlugin) {
        const metadata = pluginMetadata(plugin, offer?.plugin);
        switchTo(metadata, replaceConflicts);
        const commands = await deps.probeCommands(plugin, state, undefined, env);
        const registry = offer?.catalogSource.registry;
        const next = {
          ...base,
          ...metadata,
          commands,
          ...(offer && { catalogSource: offer.catalogSource }),
          ...(registry && { registry: sanitizeRegistryUrl(registry) }),
        };
        entries.push(next);
        await deps.saveEntries(file, entries);
        registered.set(id, next);
      }
      if (typeof target === 'string') {
        const bundle = await bundledPlugin(target);
        return register(bundle.entry, bundle.plugin);
      }
      checkConflicts(target.plugin, replaceConflicts);
      const { package: spec, registry } = target.catalogSource;
      await installPackage(state, spec, { registry, env }, async (base) => {
        const plugin = await deps.loadEntry(base);
        if (plugin.id !== id)
          throw new PierError('plugin_identity_mismatch', '插件 ID 与目录声明不符。', 409);
        await deps.validateSkills(plugin);
        await register(base, plugin);
      });
    }
    if (mutation) await apply(mutation);

    const ids = new Set<string>([...officialIds, ...origins.keys(), ...registered.keys()]);
    for (const failure of failures) if (failure.id) ids.add(failure.id);
    const unmatched = new Set(failures);
    const plugins: PluginManagementEntry[] = [];
    for (const id of ids) {
      const current = active.get(id);
      const entry = registered.get(id);
      const source = entry ?? origins.get(id);
      const official = knownId(id) && (!source || (await isOfficialEntry(id, source)));
      const failure = failures.find((f) => f.id === id || f.module === source?.module);
      if (failure) unmatched.delete(failure);
      let issue = failure && toIssue(failure);
      let plugin = current ?? deps.blocked?.get(id);
      if (knownId(id) && official && !entry && !plugin) {
        try {
          plugin = (await bundledPlugin(id)).plugin;
        } catch (error) {
          issue = toIssue({ module: id, error: String(error), stage: 'load' });
        }
      }
      const flags = plugin
        ? features(plugin)
        : { hasServer: source?.hasServer, hasWeb: source?.hasWeb, hasNode: source?.hasNode };
      const cliOnly = isCliOnly(flags);
      const enabled = entry ? entry.enabled !== false : external(id);
      const running = cliOnly
        ? enabled && !issue
        : Boolean(current) && !['resolve', 'load', 'server'].includes(issue?.stage ?? '');
      if (!entry && !official && !running && !issue) continue;
      const catalogSource = source?.catalogSource;
      const details = plugin ?? source?.details;
      const scope = plugin?.scope ?? source?.scope;
      plugins.push({
        id,
        name: details?.name ?? id,
        version: details?.version,
        description: details?.description,
        ...(scope && { scope }),
        ...(source ? declarations(source) : pluginDeclarations(plugin)),
        ...(knownId(id) && official && { display: bundledPluginDisplay[id] }),
        installed: !!entry,
        enabled,
        active: running,
        managed: !external(id) && (entry ? !envModules.has(entry.module) : official && !!plugin),
        official,
        originKind: catalogSource?.kind ?? (official ? 'official' : 'local'),
        catalogSource,
        ...flags,
        cliOnly,
        commands: source?.commands,
        issue,
      });
    }
    for (const { plugin, catalogSource, revision, stale } of offers) {
      const { id, name, description, descriptionZh, version } = plugin;
      if (knownId(id) || registered.has(id) || external(id)) continue;
      plugins.push({
        id,
        name,
        version,
        description,
        descriptionZh,
        ...pluginDeclarations(plugin),
        installed: false,
        enabled: false,
        active: false,
        managed: !stale,
        official: false,
        catalogSource,
        originKind: catalogSource.kind,
        revision,
      });
    }
    for (const plugin of plugins) {
      const conflicts = conflictsFor(plugin);
      if (conflicts.length) plugin.conflictingInstalledIds = conflicts;
    }
    issues.push(...[...unmatched].map(toIssue));
    return {
      plugins,
      sources,
      restartRequired: daemonManifestFingerprint(entries, byModule) !== startupFingerprint,
      ...(issues.length && { issues }),
    };
  }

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
