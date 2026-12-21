import type { PierPlugin } from '@ai-pier/core/plugin';
import type { PluginManifestEntry } from './plugins.ts';

export type PluginExclusivity = Pick<PierPlugin, 'id' | 'conflicts' | 'exclusiveCapabilities'>;

export function pluginsConflict(a: Partial<PluginExclusivity>, b: Partial<PluginExclusivity>) {
  if (!a.id || !b.id || a.id === b.id) return false;
  return Boolean(
    a.conflicts?.includes(b.id) ||
    b.conflicts?.includes(a.id) ||
    a.exclusiveCapabilities?.some((name) => b.exclusiveCapabilities?.includes(name)),
  );
}

export function pluginDeclarations(a?: Partial<PluginExclusivity>, b?: Partial<PluginExclusivity>) {
  const conflicts = [...new Set([...(a?.conflicts ?? []), ...(b?.conflicts ?? [])])];
  const exclusiveCapabilities = [
    ...new Set([...(a?.exclusiveCapabilities ?? []), ...(b?.exclusiveCapabilities ?? [])]),
  ];
  return {
    ...(conflicts.length && { conflicts }),
    ...(exclusiveCapabilities.length && { exclusiveCapabilities }),
  };
}

export function features(plugin: PierPlugin) {
  return {
    hasServer: typeof plugin.server === 'function',
    hasWeb: Boolean(plugin.web),
    hasNode: typeof plugin.node === 'function',
  };
}

export function isCliOnly(flags: Pick<PluginManifestEntry, 'hasServer' | 'hasWeb' | 'hasNode'>) {
  return flags.hasServer === false && flags.hasWeb === false && flags.hasNode !== true;
}

export function pluginMetadata(plugin: PierPlugin, catalog?: Partial<PluginExclusivity>) {
  const { id, name, description, version, scope } = plugin;
  return {
    id,
    details: { name, description, version },
    ...(scope && { scope }),
    ...features(plugin),
    ...pluginDeclarations(plugin, catalog),
  };
}

// Older hand-written entries may only specify a module. Use the same loaded facts
// on both sides of the comparison, even after persisting their identity on disable.
export function daemonManifestFingerprint(
  entries: readonly PluginManifestEntry[],
  byModule: ReadonlyMap<string, PierPlugin>,
) {
  return JSON.stringify(
    entries.flatMap((entry) => {
      if (entry.enabled === false) return [];
      const plugin = byModule.get(entry.module);
      const normalized = plugin ? { ...entry, ...pluginMetadata(plugin) } : entry;
      if (isCliOnly(normalized)) return [];
      const { module, id, source, options, registry, scope, hasServer, hasWeb, hasNode } =
        normalized;
      return [{ module, id, source, options, registry, scope, hasServer, hasWeb, hasNode }];
    }),
  );
}
